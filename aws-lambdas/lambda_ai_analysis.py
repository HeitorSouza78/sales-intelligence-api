"""Lambda de transcrição e análise de IA — Motor Comercial V2.1 (Guardrails + Telemetria).

Fluxo de arquitetura:
    S3 (meetings/{userId}/{meetingId}/audio.mp3)
        -> Transcrição com Diarização em Português do Brasil:
           1) Deepgram Nova-2 com mip_opt_out=true (quando DEEPGRAM_API_KEY estiver configurada)
           2) Amazon Transcribe oficial com ShowSpeakerLabels=True (fallback oficial)
        -> Numeração estável de segmentos (S001, S002, ...)
        -> Amazon Bedrock (Prompt Comercial V2.1 com citação por segmentIds + verbatimQuote)
        -> Guardrails determinísticos em Python:
           - Resolução exata de timestampSeconds a partir do segmentId citado
           - Verificação literal (>= 70% sobreposição normalizada) em handoffAudit.promises
           - Descarte obrigatório de promessas não verificadas + telemetria de custos/latência
        -> HTTP POST (urllib.request) para o webhook do backend NestJS.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Literal, TypedDict

import boto3
from botocore.exceptions import BotoCoreError, ClientError

# --------------------------------------------------------------------------- #
# Configuração e Clientes AWS / Deepgram
# --------------------------------------------------------------------------- #

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())

AWS_REGION: Final[str] = os.environ.get("AWS_REGION", "us-east-2")
BEDROCK_REGION: Final[str] = os.environ.get("BEDROCK_REGION", AWS_REGION)
BEDROCK_MODEL_BASIC: Final[str] = (
    os.environ.get("BEDROCK_MODEL_BASIC")
    or os.environ.get("BEDROCK_MODEL_ID")
    or "amazon.nova-lite-v1:0"
).strip()
BEDROCK_MODEL_ENTERPRISE: Final[str] = (
    os.environ.get("BEDROCK_MODEL_ENTERPRISE")
    or "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
).strip()
VALID_PLANS: Final[frozenset[str]] = frozenset({"BASIC", "ENTERPRISE"})
DEFAULT_PLAN: Final[str] = "BASIC"
WEBHOOK_URL: Final[str] = os.environ.get(
    "WEBHOOK_URL", "https://SEU_DOMINIO_OU_IP/meetings/webhook/aws"
).strip()
WEBHOOK_SECRET: Final[str] = os.environ.get("WEBHOOK_SECRET", "").strip()

DEEPGRAM_API_KEY: Final[str] = os.environ.get("DEEPGRAM_API_KEY", "").strip()
DEEPGRAM_LEGAL_KEYWORDS_ENABLED: Final[bool] = (
    os.environ.get("DEEPGRAM_LEGAL_KEYWORDS_ENABLED", "true").strip().lower()
    not in {"0", "false", "no", "off"}
)
DEEPGRAM_LEGAL_KEYWORDS: Final[tuple[str, ...]] = (
    "preposto:2",
    "reclamante:2",
    "reclamada:2",
    "contradita:2",
    "intrajornada:2",
    "insalubridade:2",
    "periculosidade:2",
    "holerite:2",
    "contestação:2",
    "acareação:2",
    "cerceamento:2",
    "informante:2",
    "saneamento:1.5",
    "inadimplemento:1.5",
    "TRT:1.5",
    "PJe:1.5",
)


def build_deepgram_listen_url(enable_legal_keywords: bool | None = None) -> str:
    params: list[tuple[str, str]] = [
        ("model", "nova-2"),
        ("language", "pt-BR"),
        ("smart_format", "true"),
        ("punctuate", "true"),
        ("diarize", "true"),
        ("utterances", "true"),
        ("mip_opt_out", "true"),
    ]
    use_keywords = (
        DEEPGRAM_LEGAL_KEYWORDS_ENABLED
        if enable_legal_keywords is None
        else enable_legal_keywords
    )
    if use_keywords:
        for kw in DEEPGRAM_LEGAL_KEYWORDS:
            params.append(("keywords", kw))
    return f"https://api.deepgram.com/v1/listen?{urllib.parse.urlencode(params)}"


DEEPGRAM_LISTEN_URL: Final[str] = build_deepgram_listen_url()
DEEPGRAM_TIMEOUT_SEC: Final[int] = int(os.environ.get("DEEPGRAM_TIMEOUT_SEC", "120"))

TRANSCRIBE_LANGUAGE_CODE: Final[str] = "pt-BR"
TRANSCRIBE_POLL_SEC: Final[int] = int(os.environ.get("TRANSCRIBE_POLL_SEC", "5"))
TRANSCRIBE_TIMEOUT_SEC: Final[int] = int(
    os.environ.get("TRANSCRIBE_TIMEOUT_SEC", "240")
)
WEBHOOK_TIMEOUT_SEC: Final[int] = int(os.environ.get("WEBHOOK_TIMEOUT_SEC", "15"))

VALID_MEETING_TYPES: Final[frozenset[str]] = frozenset(
    {"DEMO", "NEGOTIATION", "FOLLOW_UP", "CLOSING"}
)
VALID_DEAL_STATUSES: Final[frozenset[str]] = frozenset({"HOT", "WARM", "AT_RISK"})
VALID_PLAN_OWNERS: Final[frozenset[str]] = frozenset({"SELLER", "PROSPECT"})
VALID_PROMISE_CATEGORIES: Final[frozenset[str]] = frozenset(
    {
        "PRAZO",
        "DESCONTO_PRECO",
        "ESCOPO_ENTREGAVEL",
        "INTEGRACAO_TECNICA",
        "OUTRO",
    }
)
VALID_RISK_LEVELS: Final[frozenset[str]] = frozenset({"LOW", "MEDIUM", "HIGH"})
VALID_ACTION_TYPES: Final[frozenset[str]] = frozenset({"OBJECTION", "TASK", "BUDGET"})
VALID_OBJECTION_SEVERITIES: Final[frozenset[str]] = frozenset({"LOW", "MEDIUM", "HIGH"})

s3_client = boto3.client("s3", region_name=AWS_REGION)
transcribe_client = boto3.client("transcribe", region_name=AWS_REGION)
bedrock_runtime = boto3.client("bedrock-runtime", region_name=BEDROCK_REGION)

MeetingCategory = Literal["DEMO", "NEGOTIATION", "FOLLOW_UP", "CLOSING"]


class TranscriptSegment(TypedDict, total=False):
    segmentId: str
    startSeconds: float
    endSeconds: float
    speaker: str
    text: str


class ObjectionItem(TypedDict, total=False):
    category: str
    objection: str
    timestampSeconds: int
    severity: Literal["LOW", "MEDIUM", "HIGH"]
    handlingFeedback: str
    segmentIds: list[str]
    verbatimQuote: str
    verified: bool


class ActionItemObject(TypedDict, total=False):
    type: Literal["OBJECTION", "TASK", "BUDGET"]
    description: str
    timestampSeconds: int
    segmentIds: list[str]


class ScorecardCriterionResult(TypedDict, total=False):
    criterionId: str
    title: str
    weight: int
    met: bool
    score: int
    evidence: str
    coachingTip: str
    timestampSeconds: int
    segmentIds: list[str]


class TalkMetrics(TypedDict, total=False):
    sellerTalkPercent: int
    prospectTalkPercent: int
    longestMonologueSeconds: int
    sellerQuestionsCount: int
    speakerMapping: dict[str, str]


class MutualActionStep(TypedDict, total=False):
    step: str
    owner: Literal["SELLER", "PROSPECT"]
    dueDateText: str


class DealHealth(TypedDict, total=False):
    status: Literal["HOT", "WARM", "AT_RISK"]
    winProbability: int
    positiveSignals: list[str]
    redFlags: list[str]
    mutualActionPlan: list[MutualActionStep]


class CoachingRewriteItem(TypedDict, total=False):
    topic: str
    timestampSeconds: int
    whatYouSaid: str
    whatToSayNext: str
    rationale: str
    segmentIds: list[str]
    verified: bool


class HandoffPromiseItem(TypedDict, total=False):
    category: Literal[
        "PRAZO",
        "DESCONTO_PRECO",
        "ESCOPO_ENTREGAVEL",
        "INTEGRACAO_TECNICA",
        "OUTRO",
    ]
    promise: str
    timestampSeconds: int
    riskLevel: Literal["LOW", "MEDIUM", "HIGH"]
    alertNote: str
    segmentIds: list[str]
    verbatimQuote: str
    verified: bool


class HandoffAudit(TypedDict, total=False):
    promises: list[HandoffPromiseItem]
    handoffSummary: str


class WhatsappKit(TypedDict, total=False):
    immediateFollowUp: str
    followUp48h: str
    audioScript30s: str
    managerDigest: str


class AiTelemetry(TypedDict, total=False):
    sttProvider: str
    modelId: str
    deepgramSeconds: int
    inputTokens: int
    outputTokens: int
    discardedUnverifiedPromisesCount: int
    stageTimingsMs: dict[str, int]


class BedrockAnalysisResult(TypedDict, total=False):
    complianceScore: int
    type: MeetingCategory
    summary: str
    keywords: list[str]
    actionItems: list[str | ActionItemObject]
    scorecardResults: list[ScorecardCriterionResult]
    objections: list[ObjectionItem]
    talkMetrics: TalkMetrics
    dealHealth: DealHealth
    coachingRewrites: list[CoachingRewriteItem]
    handoffAudit: HandoffAudit
    whatsappKit: WhatsappKit
    aiTelemetry: AiTelemetry


class WebhookPayload(TypedDict, total=False):
    meetingId: str
    status: Literal["COMPLETED"]
    audioUrl: str
    complianceScore: int
    type: MeetingCategory
    notes: str
    actionItems: list[str | ActionItemObject]
    scorecardResults: list[ScorecardCriterionResult]
    transcriptSegments: list[TranscriptSegment]
    objections: list[ObjectionItem]
    talkMetrics: TalkMetrics
    dealHealth: DealHealth
    coachingRewrites: list[CoachingRewriteItem]
    handoffAudit: HandoffAudit
    whatsappKit: WhatsappKit
    aiTelemetry: AiTelemetry


AUDIO_EXTENSION_TO_MIME: Final[dict[str, str]] = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
    ".wav": "audio/wav",
    ".webm": "audio/webm",
}

AUDIO_EXTENSION_TO_TRANSCRIBE_FORMAT: Final[dict[str, str]] = {
    ".mp3": "mp3",
    ".m4a": "mp4",
    ".mp4": "mp4",
    ".ogg": "ogg",
    ".opus": "ogg",
    ".wav": "wav",
    ".webm": "webm",
}


def detect_audio_content_type(key: str, override_mime: str | None = None) -> str:
    """Resolve o Content-Type correto para envio ao Deepgram Nova-2 (.mp3/.m4a/.ogg/.opus/.wav/.webm)."""
    if override_mime:
        cleaned = override_mime.split(";")[0].strip().lower()
        if cleaned == "audio/x-m4a":
            return "audio/mp4"
        if cleaned == "audio/x-wav":
            return "audio/wav"
        if cleaned.startswith("audio/"):
            return cleaned
    ext = Path(key).suffix.lower()
    return AUDIO_EXTENSION_TO_MIME.get(ext, "audio/mpeg")


def detect_transcribe_media_format(key: str) -> str:
    ext = Path(key).suffix.lower()
    return AUDIO_EXTENSION_TO_TRANSCRIBE_FORMAT.get(ext, "mp3")


@dataclass(frozen=True, slots=True)
class SourceAudio:
    bucket: str
    key: str
    user_id: str
    meeting_id: str
    content_type: str | None = None
    plan_override: str | None = None
    playbook_id_override: str | None = None

    @property
    def s3_uri(self) -> str:
        return f"s3://{self.bucket}/{self.key}"


class PipelineAnalysisError(Exception):
    """Erro de negócio ou integração durante o pipeline de análise de IA."""


# --------------------------------------------------------------------------- #
# 1. Validação do Evento S3
# --------------------------------------------------------------------------- #


def parse_audio_record(record: dict[str, Any]) -> SourceAudio:
    s3_info = record.get("s3")
    if isinstance(s3_info, dict) and s3_info.get("bucket"):
        bucket = s3_info.get("bucket", {}).get("name", "")
        raw_key = s3_info.get("object", {}).get("key", "")
        key = urllib.parse.unquote_plus(raw_key)
    else:
        bucket = str(record.get("bucket") or "")
        key = urllib.parse.unquote_plus(str(record.get("key") or record.get("s3Key") or ""))

    parts = key.strip("/").split("/")
    if len(parts) < 4 or parts[0] != "meetings":
        raise PipelineAnalysisError(f"Chave S3 fora do padrão esperado: {key!r}")

    return SourceAudio(
        bucket=bucket,
        key=key,
        user_id=str(record.get("userId") or parts[1]),
        meeting_id=str(record.get("meetingId") or parts[2]),
        content_type=str(record.get("contentType")).strip()
        if record.get("contentType")
        else None,
        plan_override=str(record.get("plan")).strip().upper()
        if record.get("plan")
        else None,
        playbook_id_override=str(record.get("playbookId")).strip()
        if record.get("playbookId")
        else None,
    )


# --------------------------------------------------------------------------- #
# 2. Transcrição de Áudio com Diarização e IDs Estáveis (S001, S002, ...)
# --------------------------------------------------------------------------- #


def _normalize_speaker_label(raw_label: Any) -> str | None:
    if raw_label is None:
        return None
    if isinstance(raw_label, int):
        return f"Speaker {raw_label}"
    text = str(raw_label).strip()
    if not text:
        return None
    match = re.match(r"^(?:spk_|speaker\s*)(\d+)$", text, re.IGNORECASE)
    if match:
        return f"Speaker {match.group(1)}"
    return text[:80]


def assign_segment_ids(segments: list[TranscriptSegment]) -> list[TranscriptSegment]:
    """Atribui IDs estáveis (S001, S002, ...) a cada segmento da transcrição."""
    numbered: list[TranscriptSegment] = []
    for idx, seg in enumerate(segments, start=1):
        copy_seg: TranscriptSegment = dict(seg)  # type: ignore[assignment]
        copy_seg["segmentId"] = f"S{idx:03d}"
        numbered.append(copy_seg)
    return numbered


def _split_chunk_into_segments(
    chunk_text: str,
    chunk_start_sec: float,
    chunk_duration_sec: float = 45.0,
) -> list[TranscriptSegment]:
    """Divide o texto contínuo em segmentos legíveis de 1 a 2 frases."""
    cleaned = " ".join(chunk_text.split()).strip()
    if not cleaned:
        return []

    raw_sentences = [
        s.strip() for s in re.split(r"(?<=[.!?])\s+", cleaned) if s.strip()
    ]
    if not raw_sentences:
        raw_sentences = [cleaned]

    grouped: list[str] = []
    buf = ""
    for sentence in raw_sentences:
        if not buf:
            buf = sentence
        elif len(buf) + 1 + len(sentence) <= 220:
            buf = f"{buf} {sentence}"
        else:
            grouped.append(buf)
            buf = sentence
    if buf:
        grouped.append(buf)

    total_chars = sum(len(g) for g in grouped) or 1
    segments: list[TranscriptSegment] = []
    cursor = chunk_start_sec
    for text_part in grouped:
        part_duration = max(1.0, chunk_duration_sec * (len(text_part) / total_chars))
        end_sec = round(
            min(chunk_start_sec + chunk_duration_sec, cursor + part_duration), 2
        )
        segments.append(
            {
                "startSeconds": round(cursor, 2),
                "endSeconds": max(round(cursor + 0.5, 2), end_sec),
                "text": text_part,
            }
        )
        cursor = end_sec
    return assign_segment_ids(segments)


def transcribe_via_deepgram(
    source: SourceAudio,
    api_key: str,
) -> tuple[str, list[TranscriptSegment], int]:
    """Baixa o áudio do S3 (.mp3/.m4a/.ogg/.opus/.wav/.webm) e transcreve com diarização real via Deepgram Nova-2 (mip_opt_out=true)."""
    workdir = Path(tempfile.mkdtemp(prefix="dg-", dir="/tmp"))
    try:
        ext = Path(source.key).suffix.lower() or ".mp3"
        audio_path = workdir / f"audio{ext}"
        content_type = detect_audio_content_type(source.key, source.content_type)
        logger.info(
            "Baixando áudio do S3 para Deepgram Nova-2: %s (Content-Type=%s)",
            source.s3_uri,
            content_type,
        )
        s3_client.download_file(source.bucket, source.key, str(audio_path))
        audio_bytes = audio_path.read_bytes()

        req = urllib.request.Request(
            url=build_deepgram_listen_url(),
            data=audio_bytes,
            headers={
                "Authorization": f"Token {api_key}",
                "Content-Type": content_type,
                "Accept": "application/json",
                "User-Agent": "SalesIntelligence-Lambda/2.2",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=DEEPGRAM_TIMEOUT_SEC) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            raise PipelineAnalysisError(
                f"Deepgram Nova-2 retornou HTTP {exc.code}: {err_body[:300]}"
            ) from exc
        except urllib.error.URLError as exc:
            raise PipelineAnalysisError(
                f"Erro de conexão com Deepgram Nova-2: {exc.reason}"
            ) from exc

        results = payload.get("results") or {}
        metadata = payload.get("metadata") or {}
        raw_duration = metadata.get("duration")
        utterances = results.get("utterances") or []
        segments: list[TranscriptSegment] = []
        parts: list[str] = []

        if isinstance(utterances, list) and utterances:
            for utt in utterances:
                if not isinstance(utt, dict):
                    continue
                text = str(utt.get("transcript") or "").strip()
                if not text:
                    continue
                try:
                    start_sec = round(max(0.0, float(utt.get("start", 0.0))), 2)
                    end_sec = round(
                        max(start_sec + 0.5, float(utt.get("end", start_sec + 1.0))), 2
                    )
                except (TypeError, ValueError):
                    start_sec = 0.0
                    end_sec = 1.0
                speaker = _normalize_speaker_label(utt.get("speaker"))
                seg: TranscriptSegment = {
                    "startSeconds": start_sec,
                    "endSeconds": end_sec,
                    "text": text[:4000],
                }
                if speaker:
                    seg["speaker"] = speaker
                segments.append(seg)
                parts.append(text)

        if not parts:
            channels = results.get("channels") or []
            if isinstance(channels, list) and channels:
                alts = channels[0].get("alternatives") or []
                if isinstance(alts, list) and alts:
                    fallback_text = str(alts[0].get("transcript") or "").strip()
                    if fallback_text:
                        parts.append(fallback_text)
                        segments = _split_chunk_into_segments(fallback_text, 0.0, 60.0)

        full_text = " ".join(parts).strip()
        if not full_text:
            raise PipelineAnalysisError(
                "Deepgram Nova-2 não identificou fala audível no arquivo de áudio."
            )

        segments = assign_segment_ids(segments)
        max_end = max((float(s.get("endSeconds", 0.0)) for s in segments), default=0.0)
        try:
            audio_seconds = int(round(float(raw_duration))) if raw_duration else int(round(max_end))
        except (TypeError, ValueError):
            audio_seconds = int(round(max_end))

        logger.info(
            "Deepgram Nova-2 concluído (%d caracteres, %d segmentos diarizados, %ds).",
            len(full_text),
            len(segments),
            audio_seconds,
        )
        return full_text, segments, max(0, audio_seconds)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def _extract_transcribe_segments(payload: dict[str, Any]) -> list[TranscriptSegment]:
    """Constrói segmentos sincronizados e diarizados a partir de results.items do Amazon Transcribe."""
    results = payload.get("results", {})
    items = results.get("items") or []
    if not isinstance(items, list) or not items:
        return []

    speaker_by_time: dict[str, str] = {}
    speaker_labels = results.get("speaker_labels") or {}
    for seg in speaker_labels.get("segments") or []:
        label = _normalize_speaker_label(seg.get("speaker_label"))
        for sub in seg.get("items") or []:
            st = sub.get("start_time")
            if st and label:
                speaker_by_time[str(st)] = label

    segments: list[TranscriptSegment] = []
    cur_tokens: list[str] = []
    cur_start: float | None = None
    cur_end: float = 0.0
    cur_speaker: str | None = None
    sentence_count = 0

    def flush() -> None:
        nonlocal cur_tokens, cur_start, cur_end, cur_speaker, sentence_count
        if not cur_tokens or cur_start is None:
            cur_tokens = []
            cur_start = None
            sentence_count = 0
            return
        text = "".join(cur_tokens).strip()
        if text:
            seg_obj: TranscriptSegment = {
                "startSeconds": round(cur_start, 2),
                "endSeconds": round(max(cur_end, cur_start + 0.5), 2),
                "text": text[:4000],
            }
            if cur_speaker:
                seg_obj["speaker"] = cur_speaker
            segments.append(seg_obj)
        cur_tokens = []
        cur_start = None
        sentence_count = 0

    for item in items:
        item_type = item.get("type")
        alts = item.get("alternatives") or []
        content = str(alts[0].get("content", "")) if alts else ""
        if not content:
            continue

        if item_type == "punctuation":
            cur_tokens.append(content)
            if content in {".", "!", "?"}:
                sentence_count += 1
                if sentence_count >= 2 or len("".join(cur_tokens)) >= 180:
                    flush()
            continue

        raw_start = item.get("start_time")
        raw_end = item.get("end_time")
        try:
            st_val = float(raw_start) if raw_start is not None else cur_end
            en_val = float(raw_end) if raw_end is not None else st_val + 0.3
        except (TypeError, ValueError):
            st_val = cur_end
            en_val = st_val + 0.3

        speaker = speaker_by_time.get(str(raw_start)) if raw_start is not None else None
        if cur_speaker and speaker and speaker != cur_speaker and cur_tokens:
            flush()
        if cur_start is not None and (st_val - cur_end) >= 2.5 and cur_tokens:
            flush()

        if cur_start is None:
            cur_start = st_val
            cur_speaker = speaker
        elif speaker and not cur_speaker:
            cur_speaker = speaker

        if cur_tokens:
            cur_tokens.append(f" {content}")
        else:
            cur_tokens.append(content)
        cur_end = max(cur_end, en_val)

        if len("".join(cur_tokens)) >= 240:
            flush()

    flush()
    return assign_segment_ids(segments)


def transcribe_via_amazon_transcribe(
    source: SourceAudio,
) -> tuple[str, list[TranscriptSegment], int]:
    """Transcreve via Amazon Transcribe oficial (pt-BR) com diarização de speakers."""
    job_name = f"meeting-{source.meeting_id}-{uuid.uuid4().hex[:8]}"
    logger.info("Iniciando Amazon Transcribe job=%s media=%s", job_name, source.s3_uri)

    try:
        transcribe_client.start_transcription_job(
            TranscriptionJobName=job_name,
            LanguageCode=TRANSCRIBE_LANGUAGE_CODE,
            MediaFormat=detect_transcribe_media_format(source.key),
            Media={"MediaFileUri": source.s3_uri},
            Settings={
                "ShowSpeakerLabels": True,
                "MaxSpeakerLabels": 4,
            },
        )
    except ClientError as exc:
        raise PipelineAnalysisError(
            "Amazon Transcribe indisponível nesta conta AWS e DEEPGRAM_API_KEY não configurada. "
            f"Configure DEEPGRAM_API_KEY ou libere o serviço Transcribe ({exc})."
        ) from exc

    deadline = time.monotonic() + TRANSCRIBE_TIMEOUT_SEC
    while time.monotonic() < deadline:
        response = transcribe_client.get_transcription_job(
            TranscriptionJobName=job_name
        )
        job = response["TranscriptionJob"]
        status: str = job["TranscriptionJobStatus"]

        if status == "COMPLETED":
            transcript_uri: str = job["Transcript"]["TranscriptFileUri"]
            with urllib.request.urlopen(transcript_uri, timeout=30) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            transcripts = payload.get("results", {}).get("transcripts", [])
            text = " ".join(
                t.get("transcript", "").strip()
                for t in transcripts
                if t.get("transcript")
            ).strip()
            segments = _extract_transcribe_segments(payload)
            if not text:
                raise PipelineAnalysisError(
                    "Amazon Transcribe concluiu mas não extraiu fala audível do áudio."
                )
            if not segments:
                segments = _split_chunk_into_segments(text, 0.0, 60.0)
            max_end = max((float(s.get("endSeconds", 0.0)) for s in segments), default=0.0)
            return text, segments, int(round(max_end))

        if status == "FAILED":
            reason = job.get("FailureReason", "Motivo desconhecido")
            raise PipelineAnalysisError(f"Amazon Transcribe falhou: {reason}")

        time.sleep(TRANSCRIBE_POLL_SEC)

    raise PipelineAnalysisError("Timeout aguardando conclusão do Amazon Transcribe.")


def transcribe_audio_with_segments(
    source: SourceAudio,
) -> tuple[str, list[TranscriptSegment], int]:
    """Usa Deepgram Nova-2 quando DEEPGRAM_API_KEY está configurada; caso contrário Amazon Transcribe."""
    api_key = os.environ.get("DEEPGRAM_API_KEY", DEEPGRAM_API_KEY).strip()
    if api_key:
        return transcribe_via_deepgram(source, api_key)
    return transcribe_via_amazon_transcribe(source)


def transcribe_audio(source: SourceAudio) -> str:
    """Wrapper retrocompatível que retorna apenas o texto transcrito."""
    text, _, _ = transcribe_audio_with_segments(source)
    return text


# --------------------------------------------------------------------------- #
# 3. Guardrails Determinísticos: Resolução por segmentId & Verificação Literal
# --------------------------------------------------------------------------- #


_NON_WORD_RE: Final[re.Pattern[str]] = re.compile(r"[^\w\s]+", re.UNICODE)


def normalize_for_match(text: str) -> list[str]:
    """Normaliza texto para verificação literal (minúsculas, sem acentos, sem pontuação)."""
    if not text:
        return []
    decomposed = unicodedata.normalize("NFKD", text.lower())
    without_accents = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    cleaned = _NON_WORD_RE.sub(" ", without_accents)
    return [tok for tok in cleaned.split() if tok]


def _normalize_segment_ids(raw_ids: Any, valid_ids: set[str]) -> list[str]:
    if not isinstance(raw_ids, list):
        return []
    resolved: list[str] = []
    for entry in raw_ids:
        sid = str(entry or "").strip().upper()
        if sid in valid_ids and sid not in resolved:
            resolved.append(sid)
    return resolved


def resolve_timestamp_from_segments(
    segment_ids: list[str],
    segment_by_id: dict[str, TranscriptSegment],
    fallback_raw_ts: Any = None,
    max_duration_sec: int | None = None,
) -> int | None:
    """Resolve timestampSeconds exclusivamente a partir do startSeconds real do primeiro segmentId válido."""
    for sid in segment_ids:
        seg = segment_by_id.get(sid)
        if seg is not None:
            start = int(round(max(0.0, float(seg.get("startSeconds", 0.0)))))
            if max_duration_sec is not None and max_duration_sec > 0:
                return min(start, max_duration_sec)
            return start

    fallback = _parse_optional_timestamp(fallback_raw_ts)
    if fallback is not None and max_duration_sec is not None and max_duration_sec > 0:
        return min(fallback, max_duration_sec)
    return fallback


def verify_literal_quote(
    verbatim_quote: str,
    segment_ids: list[str],
    segments: list[TranscriptSegment],
    min_overlap: float = 0.70,
) -> bool:
    """Verifica se >= 70% dos tokens da citação literal existem nos segmentos citados (±1 vizinho)."""
    quote_tokens = normalize_for_match(verbatim_quote)
    if len(quote_tokens) < 2 or not segment_ids or not segments:
        return False

    index_by_id = {
        str(seg.get("segmentId", "")).upper(): idx for idx, seg in enumerate(segments)
    }
    window_indices: set[int] = set()
    for sid in segment_ids:
        idx = index_by_id.get(sid.upper())
        if idx is None:
            continue
        for neighbor in (idx - 1, idx, idx + 1):
            if 0 <= neighbor < len(segments):
                window_indices.add(neighbor)

    if not window_indices:
        return False

    corpus_text = " ".join(
        str(segments[i].get("text", "")) for i in sorted(window_indices)
    )
    corpus_tokens = set(normalize_for_match(corpus_text))
    if not corpus_tokens:
        return False

    matched = sum(1 for tok in quote_tokens if tok in corpus_tokens)
    overlap = matched / len(quote_tokens)
    return overlap >= min_overlap


# --------------------------------------------------------------------------- #
# 4. Análise Comercial V2.1 com Amazon Bedrock
# --------------------------------------------------------------------------- #


def _parse_optional_timestamp(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        sec = int(round(float(value)))
    except (TypeError, ValueError):
        return None
    return sec if 0 <= sec <= 86400 else None


def _clamp_int(value: Any, low: int, high: int, default: int) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return max(low, min(high, int(round(float(value)))))
    except (TypeError, ValueError):
        return default


def _format_mm_ss(seconds: float) -> str:
    total = max(0, int(seconds))
    mins, secs = divmod(total, 60)
    return f"{mins:02d}:{secs:02d}"


def _format_transcript_with_timestamps(
    transcript_text: str,
    segments: list[TranscriptSegment] | None,
) -> str:
    if not segments:
        return transcript_text
    lines: list[str] = []
    for idx, seg in enumerate(segments, start=1):
        sid = seg.get("segmentId") or f"S{idx:03d}"
        start = float(seg.get("startSeconds", 0))
        speaker = seg.get("speaker")
        text = str(seg.get("text", "")).strip()
        if not text:
            continue
        prefix = f"[{sid}] [{_format_mm_ss(start)}]"
        if speaker:
            lines.append(f"{prefix} [{speaker}]: {text}")
        else:
            lines.append(f"{prefix} {text}")
    return "\n".join(lines) if lines else transcript_text


def _normalize_talk_metrics(raw: Any) -> TalkMetrics | None:
    if not isinstance(raw, dict):
        return None
    seller_pct = _clamp_int(raw.get("sellerTalkPercent"), 0, 100, -1)
    prospect_pct = _clamp_int(raw.get("prospectTalkPercent"), 0, 100, -1)
    if seller_pct < 0 and prospect_pct < 0:
        return None
    if seller_pct < 0:
        seller_pct = max(0, 100 - prospect_pct)
    if prospect_pct < 0:
        prospect_pct = max(0, 100 - seller_pct)

    metrics: TalkMetrics = {
        "sellerTalkPercent": seller_pct,
        "prospectTalkPercent": prospect_pct,
        "longestMonologueSeconds": _clamp_int(
            raw.get("longestMonologueSeconds"), 0, 86400, 0
        ),
        "sellerQuestionsCount": _clamp_int(raw.get("sellerQuestionsCount"), 0, 500, 0),
    }
    raw_map = raw.get("speakerMapping")
    if isinstance(raw_map, dict):
        cleaned_map = {
            str(k).strip()[:80]: str(v).strip()[:120]
            for k, v in raw_map.items()
            if str(k).strip() and str(v).strip()
        }
        if cleaned_map:
            metrics["speakerMapping"] = cleaned_map
    return metrics


def _normalize_deal_health(raw: Any) -> DealHealth | None:
    if not isinstance(raw, dict):
        return None
    raw_status = str(raw.get("status") or "WARM").strip().upper()
    status = raw_status if raw_status in VALID_DEAL_STATUSES else "WARM"
    win_prob = _clamp_int(raw.get("winProbability"), 0, 100, 50)

    pos_raw = raw.get("positiveSignals")
    positive_signals = (
        [str(s).strip()[:400] for s in pos_raw if str(s).strip()][:10]
        if isinstance(pos_raw, list)
        else []
    )
    red_raw = raw.get("redFlags")
    red_flags = (
        [str(s).strip()[:400] for s in red_raw if str(s).strip()][:10]
        if isinstance(red_raw, list)
        else []
    )

    plan_steps: list[MutualActionStep] = []
    raw_plan = raw.get("mutualActionPlan")
    if isinstance(raw_plan, list):
        for entry in raw_plan[:15]:
            if not isinstance(entry, dict):
                continue
            step_text = str(entry.get("step") or "").strip()[:500]
            if not step_text:
                continue
            raw_owner = str(entry.get("owner") or "SELLER").strip().upper()
            owner = raw_owner if raw_owner in VALID_PLAN_OWNERS else "SELLER"
            step_obj: MutualActionStep = {
                "step": step_text,
                "owner": owner,  # type: ignore[typeddict-item]
            }
            due = str(entry.get("dueDateText") or "").strip()[:120]
            if due:
                step_obj["dueDateText"] = due
            plan_steps.append(step_obj)

    return {
        "status": status,  # type: ignore[typeddict-item]
        "winProbability": win_prob,
        "positiveSignals": positive_signals,
        "redFlags": red_flags,
        "mutualActionPlan": plan_steps,
    }


def _normalize_coaching_rewrites(
    raw: Any,
    segments: list[TranscriptSegment],
    segment_by_id: dict[str, TranscriptSegment],
    valid_ids: set[str],
    max_duration_sec: int | None,
) -> list[CoachingRewriteItem] | None:
    if not isinstance(raw, list):
        return None
    rewrites: list[CoachingRewriteItem] = []
    for entry in raw[:5]:
        if not isinstance(entry, dict):
            continue
        topic = str(entry.get("topic") or "").strip()[:160]
        what_said = str(entry.get("whatYouSaid") or "").strip()[:1000]
        what_next = str(entry.get("whatToSayNext") or "").strip()[:1200]
        rationale = str(entry.get("rationale") or "").strip()[:800]
        if not topic or not what_said or not what_next:
            continue
        seg_ids = _normalize_segment_ids(entry.get("segmentIds"), valid_ids)
        ts = resolve_timestamp_from_segments(
            seg_ids, segment_by_id, entry.get("timestampSeconds"), max_duration_sec
        )
        verified = (
            verify_literal_quote(what_said, seg_ids, segments)
            if segments and seg_ids
            else False
        )
        item: CoachingRewriteItem = {
            "topic": topic,
            "whatYouSaid": what_said,
            "whatToSayNext": what_next,
            "rationale": rationale or "Aumenta clareza de valor e avança o fechamento.",
            "verified": verified,
        }
        if seg_ids:
            item["segmentIds"] = seg_ids
        if ts is not None:
            item["timestampSeconds"] = ts
        rewrites.append(item)
    return rewrites or None


def _normalize_handoff_audit(
    raw: Any,
    segments: list[TranscriptSegment],
    segment_by_id: dict[str, TranscriptSegment],
    valid_ids: set[str],
    max_duration_sec: int | None,
) -> tuple[HandoffAudit | None, int]:
    """Normaliza handoffAudit aplicando regra rígida: descarta promessas sem verificação literal."""
    if not isinstance(raw, dict):
        return None, 0

    promises: list[HandoffPromiseItem] = []
    discarded_count = 0
    raw_promises = raw.get("promises")
    if isinstance(raw_promises, list):
        for entry in raw_promises[:25]:
            if not isinstance(entry, dict):
                continue
            promise_text = str(entry.get("promise") or "").strip()[:800]
            if not promise_text:
                continue

            seg_ids = _normalize_segment_ids(entry.get("segmentIds"), valid_ids)
            verbatim_quote = str(entry.get("verbatimQuote") or "").strip()[:600]

            # Regra rígida anti-alucinação: toda promessa precisa de segmentId válido + citação literal verificada
            if segments:
                if not seg_ids or not verify_literal_quote(
                    verbatim_quote, seg_ids, segments
                ):
                    discarded_count += 1
                    continue

            raw_cat = str(entry.get("category") or "OUTRO").strip().upper()
            category = raw_cat if raw_cat in VALID_PROMISE_CATEGORIES else "OUTRO"
            raw_risk = str(entry.get("riskLevel") or "MEDIUM").strip().upper()
            risk = raw_risk if raw_risk in VALID_RISK_LEVELS else "MEDIUM"
            ts = resolve_timestamp_from_segments(
                seg_ids, segment_by_id, entry.get("timestampSeconds"), max_duration_sec
            )

            p_item: HandoffPromiseItem = {
                "category": category,  # type: ignore[typeddict-item]
                "promise": promise_text,
                "riskLevel": risk,  # type: ignore[typeddict-item]
                "verified": True,
            }
            if seg_ids:
                p_item["segmentIds"] = seg_ids
            if verbatim_quote:
                p_item["verbatimQuote"] = verbatim_quote
            if ts is not None:
                p_item["timestampSeconds"] = ts
            alert_note = str(entry.get("alertNote") or "").strip()[:600]
            if alert_note:
                p_item["alertNote"] = alert_note
            promises.append(p_item)

    handoff_summary = str(raw.get("handoffSummary") or "").strip()[:2000]
    if not promises and not handoff_summary:
        return None, discarded_count
    return (
        {
            "promises": promises,
            "handoffSummary": handoff_summary
            or "Nenhuma promessa crítica fora do padrão foi verificada nesta reunião.",
        },
        discarded_count,
    )


def _normalize_whatsapp_kit(raw: Any) -> WhatsappKit | None:
    if not isinstance(raw, dict):
        return None
    immediate = str(raw.get("immediateFollowUp") or "").strip()[:2500]
    follow_48h = str(raw.get("followUp48h") or "").strip()[:2500]
    audio_30s = str(raw.get("audioScript30s") or "").strip()[:2000]
    manager_digest = str(raw.get("managerDigest") or "").strip()[:2000]
    if not (immediate or follow_48h or audio_30s or manager_digest):
        return None
    return {
        "immediateFollowUp": immediate,
        "followUp48h": follow_48h,
        "audioScript30s": audio_30s,
        "managerDigest": manager_digest,
    }


def _parse_and_validate_analysis(
    raw_text: str,
    segments: list[TranscriptSegment] | None = None,
) -> tuple[BedrockAnalysisResult, int]:
    """Extrai, valida e aplica guardrails determinísticos ao JSON retornado pelo Bedrock."""
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)

    match = re.search(r"\{.*\}", cleaned, re.DOTALL)
    if match:
        cleaned = match.group(0)

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        logger.error("Resposta bruta inválida do Bedrock: %s", raw_text[:1000])
        raise PipelineAnalysisError(
            "O modelo no Bedrock não retornou um JSON válido."
        ) from exc

    if not isinstance(parsed, dict):
        raise PipelineAnalysisError("A resposta do Bedrock não é um objeto JSON.")

    seg_list = assign_segment_ids(segments) if segments else []
    segment_by_id = {
        str(s.get("segmentId", "")).upper(): s for s in seg_list if s.get("segmentId")
    }
    valid_ids = set(segment_by_id.keys())
    max_duration_sec = (
        int(round(max((float(s.get("endSeconds", 0.0)) for s in seg_list), default=0.0)))
        if seg_list
        else None
    )

    try:
        score = int(round(float(parsed["complianceScore"])))
    except (KeyError, TypeError, ValueError) as exc:
        raise PipelineAnalysisError(
            "Campo 'complianceScore' ausente ou inválido no JSON do Bedrock."
        ) from exc
    score = max(0, min(100, score))

    meeting_type = str(parsed.get("type", "FOLLOW_UP")).strip().upper()
    if meeting_type not in VALID_MEETING_TYPES:
        raise PipelineAnalysisError(
            f"Campo 'type' inválido retornado pelo Bedrock: {meeting_type!r}"
        )

    summary = str(parsed.get("summary", "")).strip()
    if not summary:
        raise PipelineAnalysisError(
            "Campo 'summary' ausente ou vazio no JSON do Bedrock."
        )

    raw_keywords = parsed.get("keywords")
    if not isinstance(raw_keywords, list):
        raise PipelineAnalysisError("Campo 'keywords' deve ser uma lista de strings.")
    keywords = [str(kw).strip() for kw in raw_keywords if str(kw).strip()][:5]
    if not keywords:
        raise PipelineAnalysisError("Campo 'keywords' não retornou palavras-chave.")

    raw_items = parsed.get("actionItems", [])
    if not isinstance(raw_items, list):
        raise PipelineAnalysisError("Campo 'actionItems' deve ser uma lista.")
    action_items: list[str | ActionItemObject] = []
    for item in raw_items:
        if isinstance(item, str):
            text_item = item.strip()
            if text_item:
                action_items.append(text_item)
        elif isinstance(item, dict):
            desc = str(item.get("description") or "").strip()[:2000]
            if not desc:
                continue
            raw_type = str(item.get("type") or "TASK").strip().upper()
            resolved_type = raw_type if raw_type in VALID_ACTION_TYPES else "TASK"
            seg_ids = _normalize_segment_ids(item.get("segmentIds"), valid_ids)
            ts = resolve_timestamp_from_segments(
                seg_ids, segment_by_id, item.get("timestampSeconds"), max_duration_sec
            )
            ai_obj: ActionItemObject = {
                "type": resolved_type,  # type: ignore[typeddict-item]
                "description": desc,
            }
            if seg_ids:
                ai_obj["segmentIds"] = seg_ids
            if ts is not None:
                ai_obj["timestampSeconds"] = ts
            action_items.append(ai_obj)

    result: BedrockAnalysisResult = {
        "complianceScore": score,
        "type": meeting_type,  # type: ignore[typeddict-item]
        "summary": summary,
        "keywords": keywords,
        "actionItems": action_items,
    }

    raw_objections = parsed.get("objections")
    if isinstance(raw_objections, list):
        normalized_objections: list[ObjectionItem] = []
        for entry in raw_objections[:50]:
            if not isinstance(entry, dict):
                continue
            obj_text = str(entry.get("objection") or "").strip()[:1000]
            if not obj_text:
                continue
            category = str(entry.get("category") or "Outro").strip()[:120] or "Outro"
            raw_sev = str(entry.get("severity") or "MEDIUM").strip().upper()
            severity = raw_sev if raw_sev in VALID_OBJECTION_SEVERITIES else "MEDIUM"
            feedback = str(entry.get("handlingFeedback") or "").strip()[:1000]
            seg_ids = _normalize_segment_ids(entry.get("segmentIds"), valid_ids)
            verbatim_quote = str(entry.get("verbatimQuote") or "").strip()[:600]
            ts = resolve_timestamp_from_segments(
                seg_ids, segment_by_id, entry.get("timestampSeconds"), max_duration_sec
            )
            verified = (
                verify_literal_quote(verbatim_quote, seg_ids, seg_list)
                if seg_list and seg_ids and verbatim_quote
                else False
            )

            obj_item: ObjectionItem = {
                "category": category,
                "objection": obj_text,
                "severity": severity,  # type: ignore[typeddict-item]
                "verified": verified,
            }
            if seg_ids:
                obj_item["segmentIds"] = seg_ids
            if verbatim_quote:
                obj_item["verbatimQuote"] = verbatim_quote
            if ts is not None:
                obj_item["timestampSeconds"] = ts
            if feedback:
                obj_item["handlingFeedback"] = feedback
            normalized_objections.append(obj_item)
        if normalized_objections:
            result["objections"] = normalized_objections

    raw_scorecard = parsed.get("scorecardResults")
    if isinstance(raw_scorecard, list) and len(raw_scorecard) > 0:
        normalized_scorecard: list[ScorecardCriterionResult] = []
        for idx, entry in enumerate(raw_scorecard):
            if not isinstance(entry, dict):
                continue
            criterion_id = str(entry.get("criterionId") or f"c-{idx + 1}").strip()[:100]
            title = str(entry.get("title") or "").strip()[:160]
            if not title:
                continue
            weight = _clamp_int(entry.get("weight"), 1, 5, 3)
            c_score = _clamp_int(entry.get("score"), 0, 100, 0)
            met = bool(entry.get("met", c_score >= 60))
            evidence = str(entry.get("evidence") or "").strip()[:1000]
            coaching_tip = str(entry.get("coachingTip") or "").strip()[:1000]
            seg_ids = _normalize_segment_ids(entry.get("segmentIds"), valid_ids)
            c_ts = resolve_timestamp_from_segments(
                seg_ids, segment_by_id, entry.get("timestampSeconds"), max_duration_sec
            )

            item_res: ScorecardCriterionResult = {
                "criterionId": criterion_id,
                "title": title,
                "weight": weight,
                "met": met,
                "score": c_score,
            }
            if seg_ids:
                item_res["segmentIds"] = seg_ids
            if evidence:
                item_res["evidence"] = evidence
            if coaching_tip:
                item_res["coachingTip"] = coaching_tip
            if c_ts is not None:
                item_res["timestampSeconds"] = c_ts
            normalized_scorecard.append(item_res)

        if normalized_scorecard:
            result["scorecardResults"] = normalized_scorecard

    talk_metrics = _normalize_talk_metrics(parsed.get("talkMetrics"))
    if talk_metrics:
        result["talkMetrics"] = talk_metrics

    deal_health = _normalize_deal_health(parsed.get("dealHealth"))
    if deal_health:
        result["dealHealth"] = deal_health

    coaching_rewrites = _normalize_coaching_rewrites(
        parsed.get("coachingRewrites"),
        seg_list,
        segment_by_id,
        valid_ids,
        max_duration_sec,
    )
    if coaching_rewrites:
        result["coachingRewrites"] = coaching_rewrites

    handoff_audit, discarded_promises = _normalize_handoff_audit(
        parsed.get("handoffAudit"),
        seg_list,
        segment_by_id,
        valid_ids,
        max_duration_sec,
    )
    if handoff_audit:
        result["handoffAudit"] = handoff_audit

    whatsapp_kit = _normalize_whatsapp_kit(parsed.get("whatsappKit"))
    if whatsapp_kit:
        result["whatsappKit"] = whatsapp_kit

    return result, discarded_promises


def normalize_plan(raw_plan: str | None) -> str:
    """Valida o plano contra allowlist estrita com fallback seguro para BASIC."""
    if not raw_plan:
        return DEFAULT_PLAN
    candidate = str(raw_plan).strip().upper()
    return candidate if candidate in VALID_PLANS else DEFAULT_PLAN


_UUID_RE: Final[re.Pattern[str]] = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def get_audio_metadata(source: SourceAudio) -> tuple[str, str | None]:
    """Lê os metadados ``plan`` e ``playbook-id`` do objeto no S3 (com fallback para overrides SQS)."""
    try:
        head = s3_client.head_object(Bucket=source.bucket, Key=source.key)
        metadata = head.get("Metadata") or {}
        plan = normalize_plan(metadata.get("plan") or source.plan_override)
        raw_playbook = str(
            metadata.get("playbook-id") or source.playbook_id_override or ""
        ).strip().lower()
        playbook_id = (
            raw_playbook if raw_playbook and _UUID_RE.fullmatch(raw_playbook) else None
        )
        return plan, playbook_id
    except (ClientError, BotoCoreError) as exc:
        logger.warning(
            "Falha ao ler metadados de %s (%s). Usando fallback.",
            source.key,
            exc,
        )
        fallback_plan = normalize_plan(source.plan_override)
        raw_pb = str(source.playbook_id_override or "").strip().lower()
        fallback_pb = raw_pb if raw_pb and _UUID_RE.fullmatch(raw_pb) else None
        return fallback_plan, fallback_pb


def get_audio_plan(source: SourceAudio) -> str:
    plan, _ = get_audio_metadata(source)
    return plan


def fetch_playbook(playbook_id: str) -> dict[str, Any] | None:
    """Busca critérios do playbook via endpoint interno autenticado da API NestJS."""
    if not WEBHOOK_URL or not WEBHOOK_SECRET:
        return None
    base_url = WEBHOOK_URL.split("/meetings/webhook/aws", 1)[0].rstrip("/")
    url = f"{base_url}/playbooks/internal/{playbook_id}"
    req = urllib.request.Request(
        url=url,
        headers={
            "Accept": "application/json",
            "x-webhook-secret": WEBHOOK_SECRET,
            "ngrok-skip-browser-warning": "true",
            "User-Agent": "SalesIntelligence-Lambda/2.1",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            if isinstance(data, dict) and isinstance(data.get("criteria"), list):
                return data
    except Exception as exc:
        logger.warning(
            "Não foi possível carregar playbook %s (%s). Prosseguindo com análise geral.",
            playbook_id,
            exc,
        )
    return None


def resolve_bedrock_model_candidates(plan: str) -> list[str]:
    """Resolve a ordem de modelos Bedrock conforme o plano (Tiering de IA)."""
    resolved_plan = normalize_plan(plan)
    basic_model = (
        os.environ.get("BEDROCK_MODEL_BASIC")
        or os.environ.get("BEDROCK_MODEL_ID")
        or BEDROCK_MODEL_BASIC
    ).strip()
    enterprise_model = (
        os.environ.get("BEDROCK_MODEL_ENTERPRISE") or BEDROCK_MODEL_ENTERPRISE
    ).strip()

    if resolved_plan == "ENTERPRISE":
        ordered = (enterprise_model, basic_model, "amazon.nova-lite-v1:0")
    else:
        ordered = (basic_model, "amazon.nova-lite-v1:0", "us.amazon.nova-lite-v1:0")

    candidates: list[str] = []
    for candidate in ordered:
        if candidate and candidate not in candidates:
            candidates.append(candidate)
    return candidates


def build_v2_prompts(
    transcript_text: str,
    segments: list[TranscriptSegment] | None = None,
    playbook: dict[str, Any] | None = None,
) -> tuple[str, str, bool]:
    """Monta system_prompt e user_prompt do Motor Comercial V2.1 (citação por segmentIds)."""
    criteria_list = (
        playbook.get("criteria")
        if isinstance(playbook, dict) and isinstance(playbook.get("criteria"), list)
        else []
    )
    has_playbook = len(criteria_list) > 0
    formatted_transcript = _format_transcript_with_timestamps(
        transcript_text, segments
    )

    system_prompt = (
        "Você é um Revenue Architect, Head de Vendas B2B e Auditor de Customer Success no mercado brasileiro. "
        "Analise a transcrição numerada e diarizada (marcadores [S001] [MM:SS] [Speaker X]) e extraia inteligência comercial rigorosamente fiel ao texto.\n"
        "REGRAS CRÍTICAS ANTI-ALUCINAÇÃO:\n"
        "1. NUNCA invente falas, prazos, valores, objeções ou promessas que não estejam explicitamente na transcrição.\n"
        "2. Para CADA item em 'handoffAudit.promises', 'objections', 'coachingRewrites' e 'actionItems', informe 'segmentIds' contendo os IDs exatos (ex.: [\"S004\"]) de onde a evidência foi retirada — NÃO chute timestamps.\n"
        "3. Para CADA item em 'handoffAudit.promises' e 'objections', informe 'verbatimQuote' com um trecho literal curto copiado diretamente da transcrição.\n"
        "4. Identifique quem é o VENDEDOR e quem é o CLIENTE em 'talkMetrics.speakerMapping', estimando sellerTalkPercent + prospectTalkPercent = 100.\n"
        "5. Em 'dealHealth', classifique HOT, WARM ou AT_RISK, winProbability (0..100), positiveSignals, redFlags e mutualActionPlan.\n"
        "6. Em 'whatsappKit', gere immediateFollowUp, followUp48h, audioScript30s e managerDigest em pt-BR natural.\n"
        "7. Retorne ESTRITAMENTE um único objeto JSON válido, sem markdown e sem texto fora do JSON."
    )

    if has_playbook:
        pb_name = (
            str(playbook.get("name", "Playbook Customizado"))
            if playbook
            else "Playbook"
        )
        pb_methodology = (
            str(playbook.get("methodology", "CUSTOM")) if playbook else "CUSTOM"
        )
        criteria_lines = "\n".join(
            f'- criterionId="{c.get("id", f"c-{i+1}")}" | title="{c.get("title", "")}" | weight={c.get("weight", 3)} | pergunta: {c.get("question", "")}'
            for i, c in enumerate(criteria_list)
            if isinstance(c, dict)
        )
        scorecard_prompt_block = f"""
Além da análise comercial V2.1, audite rigorosamente a transcrição segundo o Playbook "{pb_name}" (Metodologia: {pb_methodology}).
Avalie CADA critério abaixo e inclua o array "scorecardResults" no JSON, calculando "complianceScore" como a média ponderada:
{criteria_lines}

Formato obrigatório de cada item em "scorecardResults":
{{
  "criterionId": "<exatamente o criterionId informado>",
  "title": "<título do critério>",
  "weight": <inteiro de 1 a 5>,
  "met": <true ou false>,
  "score": <inteiro de 0 a 100>,
  "evidence": "<evidência concreta da transcrição>",
  "coachingTip": "<dica prática de coaching em 1 frase>",
  "segmentIds": ["S001"]
}}
"""
        scorecard_json_field = ',\n  "scorecardResults": [ ... ]'
    else:
        scorecard_prompt_block = ""
        scorecard_json_field = ""

    user_prompt = f"""Analise a transcrição numerada e diarizada abaixo ([S001] [MM:SS] [Speaker X]).
{scorecard_prompt_block}
Retorne EXATAMENTE este objeto JSON:
{{
  "complianceScore": <inteiro 0..100>,
  "type": "<DEMO | NEGOTIATION | FOLLOW_UP | CLOSING>",
  "summary": "<resumo executivo em 1 a 3 frases fiel ao que foi dito>",
  "keywords": ["<palavra-chave 1>", "<palavra-chave 2>", "<palavra-chave 3>"],
  "actionItems": [
    {{
      "type": "<TASK | BUDGET | OBJECTION>",
      "description": "<orçamento, prazo ou próximo passo literal dito na call>",
      "segmentIds": ["S005"]
    }}
  ],
  "objections": [
    {{
      "category": "<Preço / Orçamento | Timing / Prioridade | Concorrência | Decisor / Aprovação | Segurança / Integração | Outro>",
      "objection": "<objeção levantada pelo cliente>",
      "segmentIds": ["S002"],
      "verbatimQuote": "<trecho literal exato da transcrição>",
      "severity": "<LOW | MEDIUM | HIGH>",
      "handlingFeedback": "<avaliação do contorno ou sugestão prática>"
    }}
  ],
  "talkMetrics": {{
    "sellerTalkPercent": <inteiro 0..100>,
    "prospectTalkPercent": <inteiro 0..100>,
    "longestMonologueSeconds": <inteiro em segundos>,
    "sellerQuestionsCount": <inteiro>,
    "speakerMapping": {{"Speaker 0": "Vendedor", "Speaker 1": "Cliente"}}
  }},
  "dealHealth": {{
    "status": "<HOT | WARM | AT_RISK>",
    "winProbability": <inteiro 0..100>,
    "positiveSignals": ["<sinal concreto de compra>"],
    "redFlags": ["<risco ou alerta concreto>"],
    "mutualActionPlan": [
      {{
        "step": "<próximo passo acordado>",
        "owner": "<SELLER | PROSPECT>",
        "dueDateText": "<prazo mencionado>"
      }}
    ]
  }},
  "coachingRewrites": [
    {{
      "topic": "<tema do momento>",
      "segmentIds": ["S003"],
      "whatYouSaid": "<fala real do vendedor>",
      "whatToSayNext": "<script pronto em pt-BR para usar na próxima call>",
      "rationale": "<por que esta resposta converte melhor>"
    }}
  ],
  "handoffAudit": {{
    "promises": [
      {{
        "category": "<PRAZO | DESCONTO_PRECO | ESCOPO_ENTREGAVEL | INTEGRACAO_TECNICA | OUTRO>",
        "promise": "<compromisso assumido pelo vendedor>",
        "segmentIds": ["S003"],
        "verbatimQuote": "<trecho literal exato da transcrição comprovando a promessa>",
        "riskLevel": "<LOW | MEDIUM | HIGH>",
        "alertNote": "<alerta para CS/Implementação>"
      }}
    ],
    "handoffSummary": "<termo conciso de passagem de bastão Vendas -> Onboarding/CS>"
  }},
  "whatsappKit": {{
    "immediateFollowUp": "<mensagem pronta de WhatsApp pós-call imediato>",
    "followUp48h": "<mensagem de follow-up 48h natural>",
    "audioScript30s": "<roteiro curto de áudio de 30s para WhatsApp>",
    "managerDigest": "<resumo de 3 linhas para o gestor>"
  }}{scorecard_json_field}
}}

Transcrição da reunião:
\"\"\"
{formatted_transcript}
\"\"\"
"""
    return system_prompt, user_prompt, has_playbook


def analyze_transcript_with_bedrock(
    transcript_text: str,
    plan: str = DEFAULT_PLAN,
    meeting_id: str | None = None,
    playbook: dict[str, Any] | None = None,
    segments: list[TranscriptSegment] | None = None,
) -> BedrockAnalysisResult:
    """Envia a transcrição numerada ao Amazon Bedrock, aplica guardrails e coleta telemetria."""
    resolved_plan = normalize_plan(plan)
    system_prompt, user_prompt, has_playbook = build_v2_prompts(
        transcript_text, segments=segments, playbook=playbook
    )

    candidates = resolve_bedrock_model_candidates(resolved_plan)
    max_tokens = 4500 if has_playbook else 4096

    raw_text = ""
    used_model_id = ""
    input_tokens = 0
    output_tokens = 0
    last_exc: Exception | None = None
    t_bedrock_start = time.monotonic()

    for model_id in candidates:
        try:
            response = bedrock_runtime.converse(
                modelId=model_id,
                system=[{"text": system_prompt}],
                messages=[{"role": "user", "content": [{"text": user_prompt}]}],
                inferenceConfig={"maxTokens": max_tokens, "temperature": 0.15},
            )
            blocks = response.get("output", {}).get("message", {}).get("content", [])
            raw_text = "".join(b.get("text", "") for b in blocks).strip()
            usage = response.get("usage") or {}
            input_tokens = int(usage.get("inputTokens") or 0)
            output_tokens = int(usage.get("outputTokens") or 0)
            if raw_text:
                used_model_id = model_id
                break
        except ClientError as exc:
            last_exc = exc
            logger.warning(
                json.dumps(
                    {
                        "event": "bedrock_model_unavailable",
                        "meetingId": meeting_id,
                        "plan": resolved_plan,
                        "modelId": model_id,
                        "errorCode": exc.response.get("Error", {}).get(
                            "Code", "Unknown"
                        ),
                    }
                )
            )

    bedrock_ms = int(round((time.monotonic() - t_bedrock_start) * 1000))

    if not raw_text:
        raise PipelineAnalysisError(
            f"Não foi possível invocar nenhum modelo no Bedrock: {last_exc}"
        )

    result, discarded_promises = _parse_and_validate_analysis(
        raw_text, segments=segments
    )
    result["aiTelemetry"] = {
        "modelId": used_model_id,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "discardedUnverifiedPromisesCount": discarded_promises,
        "stageTimingsMs": {
            "bedrockMs": bedrock_ms,
        },
    }

    logger.info(
        json.dumps(
            {
                "event": "bedrock_analysis_completed",
                "meetingId": meeting_id,
                "plan": resolved_plan,
                "modelId": used_model_id,
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "bedrockMs": bedrock_ms,
                "discardedUnverifiedPromisesCount": discarded_promises,
                "complianceScore": result["complianceScore"],
                "meetingType": result["type"],
            }
        )
    )
    return result


# --------------------------------------------------------------------------- #
# 5. Envio do Webhook para o Backend NestJS
# --------------------------------------------------------------------------- #


def _format_notes(summary: str, keywords: list[str]) -> str:
    keywords_formatted = ", ".join(keywords)
    return f"Resumo: {summary}\n\nPalavras-chave: {keywords_formatted}"


PROCEDURAL_INCIDENT_PATTERNS: Final[tuple[tuple[str, str, str], ...]] = (
    ("CONTRADITA", "Contradita de Testemunha", r"\bcontradit[a-zçãõ]*\b"),
    ("PROTESTO", "Protesto em Ata", r"\bprotest[oa]s?\b"),
    (
        "INDEFERIMENTO_PERGUNTA",
        "Indeferimento de Pergunta",
        r"\bindefir[oa]\b|\bindeferid[ao]s?\b|\bindeferimento\b",
    ),
    ("CERCEAMENTO_DEFESA", "Cerceamento de Defesa", r"\bcerceamento\b"),
    ("PELA_ORDEM", "Questão de Ordem", r"\bpela\s+ordem\b"),
    (
        "SUSPEICAO_IMPEDIMENTO",
        "Suspeição / Impedimento",
        r"\bsuspei[cç][aã]o\b|\bimpedimento\b|\bamigo\s+[ií]ntimo\b",
    ),
    ("ACAREACAO", "Pedido de Acareação", r"\bacarea[cç][aã]o\b"),
    (
        "COMPROMISSO_LEGAL",
        "Compromisso Legal / Advertência",
        r"\bcompromisso\s+legal\b|\bsem\s+compromisso\b|\bouvid[ao]\s+como\s+informante\b",
    ),
)


def detect_procedural_incidents(
    segments: list[TranscriptSegment] | None,
) -> list[dict[str, Any]]:
    """Varredura determinística de incidentes processuais nos segmentos numerados."""
    if not segments:
        return []
    numbered = assign_segment_ids(segments)
    incidents: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str]] = set()
    for seg in numbered:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        seg_id = str(seg.get("segmentId") or "")
        start_sec = int(round(max(0.0, float(seg.get("startSeconds") or 0.0))))
        speaker = str(seg.get("speaker") or "").strip() or None
        for inc_type, label, pattern in PROCEDURAL_INCIDENT_PATTERNS:
            if re.search(pattern, text, flags=re.IGNORECASE):
                dedup = (seg_id, inc_type)
                if dedup in seen_keys:
                    continue
                seen_keys.add(dedup)
                item: dict[str, Any] = {
                    "type": inc_type,
                    "label": label,
                    "segmentId": seg_id,
                    "timestampSeconds": start_sec,
                    "verbatimQuote": text[:400],
                }
                if speaker:
                    item["speaker"] = speaker
                incidents.append(item)
    return incidents


def send_webhook(
    source: SourceAudio,
    analysis: BedrockAnalysisResult,
    transcript_segments: list[TranscriptSegment] | None = None,
    procedural_incidents: list[dict[str, Any]] | None = None,
) -> None:
    if not WEBHOOK_URL:
        raise PipelineAnalysisError("Variável de ambiente WEBHOOK_URL não configurada.")
    if not WEBHOOK_SECRET:
        raise PipelineAnalysisError(
            "Variável de ambiente WEBHOOK_SECRET não configurada."
        )

    formatted_notes = _format_notes(analysis["summary"], analysis["keywords"])

    payload: WebhookPayload = {
        "meetingId": source.meeting_id,
        "status": "COMPLETED",
        "audioUrl": source.s3_uri,
        "complianceScore": analysis["complianceScore"],
        "type": analysis["type"],
        "notes": formatted_notes,
        "actionItems": analysis["actionItems"],
    }
    if analysis.get("scorecardResults"):
        payload["scorecardResults"] = analysis["scorecardResults"]
    if analysis.get("objections"):
        payload["objections"] = analysis["objections"]
    if transcript_segments:
        payload["transcriptSegments"] = transcript_segments
    if analysis.get("talkMetrics"):
        payload["talkMetrics"] = analysis["talkMetrics"]
    if analysis.get("dealHealth"):
        payload["dealHealth"] = analysis["dealHealth"]
    if analysis.get("coachingRewrites"):
        payload["coachingRewrites"] = analysis["coachingRewrites"]
    if analysis.get("handoffAudit"):
        payload["handoffAudit"] = analysis["handoffAudit"]
    if analysis.get("whatsappKit"):
        payload["whatsappKit"] = analysis["whatsappKit"]
    if analysis.get("aiTelemetry"):
        payload["aiTelemetry"] = analysis["aiTelemetry"]
    if procedural_incidents:
        payload["proceduralIncidents"] = procedural_incidents  # type: ignore[typeddict-unknown-key]

    body_bytes = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url=WEBHOOK_URL,
        data=body_bytes,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "x-webhook-secret": WEBHOOK_SECRET,
            "ngrok-skip-browser-warning": "true",
            "User-Agent": "SalesIntelligence-Lambda/2.1",
        },
        method="POST",
    )

    logger.info(
        "Enviando webhook POST para %s (meetingId=%s, bytes=%d)",
        WEBHOOK_URL,
        source.meeting_id,
        len(body_bytes),
    )

    try:
        with urllib.request.urlopen(req, timeout=WEBHOOK_TIMEOUT_SEC) as response:
            status_code = response.getcode()
            resp_body = response.read().decode("utf-8", errors="replace")
            logger.info("Webhook entregue HTTP %s: %s", status_code, resp_body)
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise PipelineAnalysisError(
            f"Falha no webhook HTTP {exc.code}: {err_body[:300]}"
        ) from exc
    except urllib.error.URLError as exc:
        raise PipelineAnalysisError(
            f"Erro de conexão ao enviar webhook para {WEBHOOK_URL}: {exc.reason}"
        ) from exc


# --------------------------------------------------------------------------- #
# 6. Handler Principal da Lambda
# --------------------------------------------------------------------------- #


def process_audio_record(record: dict[str, Any]) -> str:
    t_total_start = time.monotonic()
    source = parse_audio_record(record)
    plan, playbook_id = get_audio_metadata(source)
    playbook = fetch_playbook(playbook_id) if playbook_id else None
    stt_provider = (
        "deepgram_nova2"
        if os.environ.get("DEEPGRAM_API_KEY", DEEPGRAM_API_KEY).strip()
        else "amazon_transcribe"
    )
    logger.info(
        json.dumps(
            {
                "event": "ai_pipeline_started",
                "meetingId": source.meeting_id,
                "userId": source.user_id,
                "plan": plan,
                "playbookId": playbook_id,
                "playbookLoaded": playbook is not None,
                "sttProvider": stt_provider,
                "key": source.key,
            }
        )
    )

    t_stt_start = time.monotonic()
    transcript_text, transcript_segments, audio_seconds = (
        transcribe_audio_with_segments(source)
    )
    transcription_ms = int(round((time.monotonic() - t_stt_start) * 1000))

    analysis = analyze_transcript_with_bedrock(
        transcript_text,
        plan=plan,
        meeting_id=source.meeting_id,
        playbook=playbook,
        segments=transcript_segments,
    )

    total_ms = int(round((time.monotonic() - t_total_start) * 1000))
    telemetry: AiTelemetry = dict(analysis.get("aiTelemetry") or {})  # type: ignore[assignment]
    timings = dict(telemetry.get("stageTimingsMs") or {})
    timings["transcriptionMs"] = transcription_ms
    timings["totalMs"] = total_ms
    telemetry["sttProvider"] = stt_provider
    telemetry["deepgramSeconds"] = audio_seconds
    telemetry["stageTimingsMs"] = timings
    analysis["aiTelemetry"] = telemetry

    procedural_incidents = detect_procedural_incidents(transcript_segments)
    send_webhook(
        source,
        analysis,
        transcript_segments=transcript_segments,
        procedural_incidents=procedural_incidents,
    )
    return source.meeting_id


def extract_s3_records_from_sqs_body(body: str) -> list[dict[str, Any]]:
    try:
        payload = json.loads(body)
    except json.JSONDecodeError as exc:
        raise PipelineAnalysisError(f"Body SQS não é JSON válido: {exc}") from exc

    if not isinstance(payload, dict):
        raise PipelineAnalysisError("Body SQS deve ser um objeto JSON.")

    if payload.get("Event") == "s3:TestEvent":
        logger.info("Ignorando evento s3:TestEvent recebido via SQS.")
        return []

    records = payload.get("Records")
    if isinstance(records, list):
        enriched: list[dict[str, Any]] = []
        for rec in records:
            if isinstance(rec, dict):
                merged = dict(rec)
                for field in ("plan", "playbookId", "contentType", "meetingId", "userId"):
                    if field not in merged and payload.get(field) is not None:
                        merged[field] = payload[field]
                enriched.append(merged)
        return enriched

    if payload.get("bucket") and (payload.get("key") or payload.get("s3Key")):
        return [payload]

    raise PipelineAnalysisError("Mensagem SQS sem lista 'Records' nem payload direto de áudio.")


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    if event.get("Event") == "s3:TestEvent":
        logger.info("Ignorando evento s3:TestEvent direto.")
        return {"status": "ok", "processedMeetings": []}

    records = event.get("Records", [])
    is_sqs_event = any(r.get("eventSource") == "aws:sqs" for r in records)

    if is_sqs_event:
        batch_item_failures: list[dict[str, str]] = []
        for sqs_record in records:
            message_id = str(sqs_record.get("messageId", ""))
            try:
                s3_records = extract_s3_records_from_sqs_body(
                    str(sqs_record.get("body", ""))
                )
                for s3_record in s3_records:
                    process_audio_record(s3_record)
            except (ClientError, BotoCoreError):
                logger.exception("Erro AWS em SQS messageId=%s", message_id)
                if message_id:
                    batch_item_failures.append({"itemIdentifier": message_id})
            except Exception:
                logger.exception("Erro ao processar SQS messageId=%s", message_id)
                if message_id:
                    batch_item_failures.append({"itemIdentifier": message_id})

        return {"batchItemFailures": batch_item_failures}

    processed_meetings: list[str] = []
    errors: list[str] = []

    for record in records:
        try:
            meeting_id = process_audio_record(record)
            processed_meetings.append(meeting_id)
        except (ClientError, BotoCoreError) as exc:
            logger.exception("Erro de comunicação com serviços AWS")
            errors.append(f"AWS service error: {exc}")
        except Exception as exc:
            logger.exception("Erro ao processar registro de áudio")
            errors.append(str(exc))

    if errors:
        raise RuntimeError(
            f"{len(errors)}/{len(records)} registro(s) falharam na análise de IA: {errors}"
        )

    return {"status": "ok", "processedMeetings": processed_meetings}
