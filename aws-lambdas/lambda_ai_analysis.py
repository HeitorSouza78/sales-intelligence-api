"""Lambda de transcrição e análise jurídica de audiências — Oitiva V3.0 (Enxuto + Anti-Replay).

Fluxo de arquitetura:
    S3 (meetings/{userId}/{meetingId}/audio.{ext})
        -> Transcrição com Diarização em Português do Brasil:
           1) Deepgram Nova-2 com mip_opt_out=true + 16 keywords jurídicas (quando DEEPGRAM_API_KEY configurada)
           2) Amazon Transcribe oficial com ShowSpeakerLabels=True (fallback oficial)
        -> Numeração estável de segmentos (S001, S002, ...)
        -> Amazon Bedrock (Prompt Jurídico Enxuto OITIVA_LEGAL_V3):
           - hearingSummary (3 a 5 linhas factuais)
           - keyFacts (até 10 fatos objetivos ancorados com segmentIds + verbatimQuote)
           - legalTopics (até 8 temas jurídicos)
           - preliminaryIncidents (mesclados e deduplicados com scanner determinístico)
        -> Guardrails determinísticos em Python:
           - Resolução exata de timestampSeconds a partir do segmentId citado
           - Verificação literal (>= 70% sobreposição normalizada na janela ±1) para keyFacts
           - Descarte obrigatório de fatos sem âncora literal verificada
        -> HTTP POST assinado com HMAC-SHA256 anti-replay:
           - Formato assinado: "{timestamp}.{raw_body}"
           - Headers: X-Webhook-Timestamp, X-Webhook-Signature, User-Agent: Oitiva-Lambda/3.0

Higiene de logs (Segredo de Justiça / LGPD):
    NUNCA registra em log texto de transcrição, falas de depoentes, nomes de partes,
    citações literais, chaves secretas ou URLs pré-assinadas completas.
"""

from __future__ import annotations

import hashlib
import hmac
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
from typing import Any, Final, TypedDict

import boto3
from botocore.exceptions import BotoCoreError, ClientError

# --------------------------------------------------------------------------- #
# Configuração e Clientes AWS / Deepgram
# --------------------------------------------------------------------------- #

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())

PROMPT_VERSION: Final[str] = "OITIVA_LEGAL_V3"
LAMBDA_USER_AGENT: Final[str] = "Oitiva-Lambda/3.0"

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

VALID_INCIDENT_TYPES: Final[frozenset[str]] = frozenset(
    {
        "CONTRADITA",
        "PROTESTO",
        "INDEFERIMENTO_PERGUNTA",
        "CERCEAMENTO_DEFESA",
        "PELA_ORDEM",
        "SUSPEICAO_IMPEDIMENTO",
        "ACAREACAO",
        "COMPROMISSO_LEGAL",
    }
)

s3_client = boto3.client("s3", region_name=AWS_REGION)
transcribe_client = boto3.client("transcribe", region_name=AWS_REGION)
bedrock_runtime = boto3.client("bedrock-runtime", region_name=BEDROCK_REGION)


class TranscriptSegment(TypedDict, total=False):
    segmentId: str
    startSeconds: float
    endSeconds: float
    speaker: str
    text: str


class LegalKeyFact(TypedDict, total=False):
    fact: str
    speaker: str
    segmentIds: list[str]
    verbatimQuote: str
    timestampSeconds: int
    verified: bool


class ProceduralIncidentItem(TypedDict, total=False):
    type: str
    label: str
    segmentId: str
    timestampSeconds: int
    verbatimQuote: str
    speaker: str


class AiTelemetry(TypedDict, total=False):
    sttProvider: str
    modelId: str
    deepgramSeconds: int
    inputTokens: int
    outputTokens: int
    discardedUnverifiedPromisesCount: int
    stageTimingsMs: dict[str, int]


class LegalBedrockAnalysisResult(TypedDict, total=False):
    promptVersion: str
    hearingSummary: str
    summary: str
    keyFacts: list[LegalKeyFact]
    legalTopics: list[str]
    preliminaryIncidents: list[ProceduralIncidentItem]
    aiTelemetry: AiTelemetry


class WebhookPayload(TypedDict, total=False):
    meetingId: str
    status: str
    audioUrl: str
    promptVersion: str
    hearingSummary: str
    summary: str
    notes: str
    keyFacts: list[LegalKeyFact]
    legalTopics: list[str]
    proceduralIncidents: list[ProceduralIncidentItem]
    transcriptSegments: list[TranscriptSegment]
    durationSeconds: int
    usageMetrics: AiTelemetry
    aiTelemetry: AiTelemetry
    actionItems: list[Any]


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

    @property
    def s3_uri(self) -> str:
        return f"s3://{self.bucket}/{self.key}"


class PipelineAnalysisError(Exception):
    """Erro de negócio ou integração durante o pipeline de análise jurídica."""


# --------------------------------------------------------------------------- #
# 1. Validação do Evento S3 / SQS
# --------------------------------------------------------------------------- #


def parse_audio_record(record: dict[str, Any]) -> SourceAudio:
    s3_info = record.get("s3")
    if isinstance(s3_info, dict) and s3_info.get("bucket"):
        bucket = s3_info.get("bucket", {}).get("name", "")
        raw_key = s3_info.get("object", {}).get("key", "")
        key = urllib.parse.unquote_plus(raw_key)
    else:
        bucket = str(record.get("bucket") or "")
        key = urllib.parse.unquote_plus(
            str(record.get("key") or record.get("s3Key") or "")
        )

    parts = key.strip("/").split("/")
    if len(parts) < 4 or parts[0] != "meetings":
        raise PipelineAnalysisError("Chave S3 fora do padrão esperado.")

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
    """Baixa o áudio do S3 e transcreve com diarização real via Deepgram Nova-2 (mip_opt_out=true)."""
    workdir = Path(tempfile.mkdtemp(prefix="dg-", dir="/tmp"))
    try:
        ext = Path(source.key).suffix.lower() or ".mp3"
        audio_path = workdir / f"audio{ext}"
        content_type = detect_audio_content_type(source.key, source.content_type)
        logger.info(
            json.dumps(
                {
                    "event": "stt_download_started",
                    "meetingId": source.meeting_id,
                    "sttProvider": "deepgram_nova2",
                    "contentType": content_type,
                }
            )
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
                "User-Agent": LAMBDA_USER_AGENT,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=DEEPGRAM_TIMEOUT_SEC) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raise PipelineAnalysisError(
                f"Deepgram Nova-2 retornou HTTP {exc.code}."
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
            audio_seconds = (
                int(round(float(raw_duration)))
                if raw_duration
                else int(round(max_end))
            )
        except (TypeError, ValueError):
            audio_seconds = int(round(max_end))

        logger.info(
            json.dumps(
                {
                    "event": "stt_completed",
                    "meetingId": source.meeting_id,
                    "sttProvider": "deepgram_nova2",
                    "segmentsCount": len(segments),
                    "durationSeconds": max(0, audio_seconds),
                }
            )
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
    logger.info(
        json.dumps(
            {
                "event": "stt_started",
                "meetingId": source.meeting_id,
                "sttProvider": "amazon_transcribe",
                "jobName": job_name,
            }
        )
    )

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
            "Amazon Transcribe indisponível e DEEPGRAM_API_KEY não configurada."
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
                    "Amazon Transcribe concluiu mas não extraiu fala audível."
                )
            if not segments:
                segments = _split_chunk_into_segments(text, 0.0, 60.0)
            max_end = max(
                (float(s.get("endSeconds", 0.0)) for s in segments), default=0.0
            )
            audio_seconds = max(0, int(round(max_end)))
            logger.info(
                json.dumps(
                    {
                        "event": "stt_completed",
                        "meetingId": source.meeting_id,
                        "sttProvider": "amazon_transcribe",
                        "segmentsCount": len(segments),
                        "durationSeconds": audio_seconds,
                    }
                )
            )
            return text, segments, audio_seconds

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


def _parse_optional_timestamp(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        sec = int(round(float(value)))
    except (TypeError, ValueError):
        return None
    return sec if 0 <= sec <= 86400 else None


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
# 4. Scanner Determinístico de Incidentes Processuais
# --------------------------------------------------------------------------- #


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

INCIDENT_LABEL_BY_TYPE: Final[dict[str, str]] = {
    inc_type: label for inc_type, label, _ in PROCEDURAL_INCIDENT_PATTERNS
}


def detect_procedural_incidents(
    segments: list[TranscriptSegment] | None,
) -> list[ProceduralIncidentItem]:
    """Varredura determinística de incidentes processuais nos segmentos numerados."""
    if not segments:
        return []
    numbered = assign_segment_ids(segments)
    incidents: list[ProceduralIncidentItem] = []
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
                item: ProceduralIncidentItem = {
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


def merge_procedural_incidents(
    deterministic: list[ProceduralIncidentItem],
    preliminary: list[ProceduralIncidentItem] | None,
) -> list[ProceduralIncidentItem]:
    """Mescla e deduplica incidentes determinísticos e preliminares do Bedrock por (segmentId, type)."""
    merged: list[ProceduralIncidentItem] = []
    seen: set[tuple[str, str]] = set()
    for source_list in (deterministic, preliminary or []):
        for item in source_list:
            seg_id = str(item.get("segmentId") or "").strip().upper()
            inc_type = str(item.get("type") or "").strip().upper()
            if not seg_id or inc_type not in VALID_INCIDENT_TYPES:
                continue
            key = (seg_id, inc_type)
            if key in seen:
                continue
            seen.add(key)
            merged.append(item)
    merged.sort(key=lambda x: int(x.get("timestampSeconds", 0)))
    return merged


# --------------------------------------------------------------------------- #
# 5. Motor Jurídico Enxuto Oitiva V3.0 com Amazon Bedrock
# --------------------------------------------------------------------------- #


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


def normalize_plan(raw_plan: str | None) -> str:
    """Valida o plano contra allowlist estrita com fallback seguro para BASIC."""
    if not raw_plan:
        return DEFAULT_PLAN
    candidate = str(raw_plan).strip().upper()
    return candidate if candidate in VALID_PLANS else DEFAULT_PLAN


def get_audio_metadata(source: SourceAudio) -> tuple[str, None]:
    """Lê o metadado ``plan`` do objeto no S3 (com fallback para override SQS)."""
    try:
        head = s3_client.head_object(Bucket=source.bucket, Key=source.key)
        metadata = head.get("Metadata") or {}
        plan = normalize_plan(metadata.get("plan") or source.plan_override)
        return plan, None
    except (ClientError, BotoCoreError):
        logger.warning(
            json.dumps(
                {
                    "event": "s3_metadata_fallback",
                    "meetingId": source.meeting_id,
                }
            )
        )
        return normalize_plan(source.plan_override), None


def get_audio_plan(source: SourceAudio) -> str:
    plan, _ = get_audio_metadata(source)
    return plan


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


def build_legal_v3_prompts(
    transcript_text: str,
    segments: list[TranscriptSegment] | None = None,
) -> tuple[str, str]:
    """Monta system_prompt e user_prompt do Motor Jurídico Enxuto (OITIVA_LEGAL_V3)."""
    formatted_transcript = _format_transcript_with_timestamps(
        transcript_text, segments
    )

    system_prompt = (
        "Você é um assistente técnico de auditoria de prova oral da plataforma jurídica Oitiva (CLT e CPC brasileiro). "
        "Analise a transcrição numerada e diarizada (marcadores [S001] [MM:SS] [Speaker X]) e extraia APENAS fatos objetivos e temas jurídicos estritamente presentes no texto.\n"
        "REGRAS RÍGIDAS ANTI-ALUCINAÇÃO E DE ÉTICA (OAB):\n"
        "1. NUNCA invente falas, fatos, datas, valores, nomes ou conclusões jurídicas não ditas explicitamente.\n"
        "2. NÃO emita aconselhamento jurídico, parecer de mérito ou veredito.\n"
        "3. Para CADA item em 'keyFacts' (máximo 10), informe obrigatoriamente 'segmentIds' com IDs reais da transcrição (ex.: [\"S014\"]) e 'verbatimQuote' com um trecho literal curto copiado exatamente da fala.\n"
        "4. Em 'preliminaryIncidents', sinalize apenas incidentes processuais reais ocorridos na audiência (CONTRADITA, PROTESTO, INDEFERIMENTO_PERGUNTA, CERCEAMENTO_DEFESA, PELA_ORDEM, SUSPEICAO_IMPEDIMENTO, ACAREACAO, COMPROMISSO_LEGAL), sempre com 'segmentId' real.\n"
        "5. Retorne ESTRITAMENTE um único objeto JSON válido, sem markdown e sem texto fora do JSON."
    )

    user_prompt = f"""Analise a transcrição jurídica numerada e diarizada abaixo ([S001] [MM:SS] [Speaker X]).
Retorne EXATAMENTE este objeto JSON enxuto:
{{
  "hearingSummary": "<resumo factual e objetivo da audiência em 3 a 5 linhas, sem invenção de fatos e sem aconselhamento jurídico>",
  "keyFacts": [
    {{
      "fact": "<fato objetivo declarado na audiência>",
      "speaker": "<Speaker 0 ou rótulo presente na transcrição>",
      "segmentIds": ["S004"],
      "verbatimQuote": "<trecho literal curto copiado exatamente do segmento citado>"
    }}
  ],
  "legalTopics": [
    "<tema jurídico 1, ex.: horas extras>",
    "<tema jurídico 2, ex.: intervalo intrajornada>"
  ],
  "preliminaryIncidents": [
    {{
      "type": "<CONTRADITA | PROTESTO | INDEFERIMENTO_PERGUNTA | CERCEAMENTO_DEFESA | PELA_ORDEM | SUSPEICAO_IMPEDIMENTO | ACAREACAO | COMPROMISSO_LEGAL>",
      "segmentId": "S008",
      "verbatimQuote": "<trecho literal curto do incidente>"
    }}
  ]
}}

Transcrição da audiência:
\"\"\"
{formatted_transcript}
\"\"\"
"""
    return system_prompt, user_prompt


def _parse_and_validate_legal_analysis(
    raw_text: str,
    segments: list[TranscriptSegment] | None = None,
) -> tuple[LegalBedrockAnalysisResult, int]:
    """Extrai, valida e aplica guardrails determinísticos ao JSON jurídico OITIVA_LEGAL_V3."""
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
        logger.error("Bedrock retornou JSON inválido (conteúdo omitido por sigilo).")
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
        int(
            round(
                max((float(s.get("endSeconds", 0.0)) for s in seg_list), default=0.0)
            )
        )
        if seg_list
        else None
    )

    hearing_summary = str(
        parsed.get("hearingSummary") or parsed.get("summary") or ""
    ).strip()[:4000]
    if not hearing_summary:
        raise PipelineAnalysisError(
            "Campo 'hearingSummary' ausente ou vazio no JSON do Bedrock."
        )

    raw_topics = parsed.get("legalTopics") or parsed.get("keywords") or []
    legal_topics: list[str] = []
    if isinstance(raw_topics, list):
        for kw in raw_topics:
            item = str(kw or "").strip()[:100]
            if item and item not in legal_topics:
                legal_topics.append(item)
            if len(legal_topics) >= 8:
                break

    key_facts: list[LegalKeyFact] = []
    discarded_facts = 0
    raw_facts = parsed.get("keyFacts")
    if isinstance(raw_facts, list):
        for entry in raw_facts[:15]:
            if not isinstance(entry, dict):
                continue
            fact_text = str(entry.get("fact") or "").strip()[:800]
            if not fact_text:
                continue
            seg_ids = _normalize_segment_ids(entry.get("segmentIds"), valid_ids)
            verbatim_quote = str(entry.get("verbatimQuote") or "").strip()[:600]

            # Guardrail rígido anti-alucinação: descarta fatos sem segmentId real + verificação literal >= 70%
            if seg_list:
                if not seg_ids or not verify_literal_quote(
                    verbatim_quote, seg_ids, seg_list
                ):
                    discarded_facts += 1
                    continue

            ts = resolve_timestamp_from_segments(
                seg_ids, segment_by_id, entry.get("timestampSeconds"), max_duration_sec
            )
            speaker = str(entry.get("speaker") or "").strip()[:80]
            if not speaker and seg_ids:
                first_seg = segment_by_id.get(seg_ids[0])
                if first_seg and first_seg.get("speaker"):
                    speaker = str(first_seg["speaker"])

            fact_item: LegalKeyFact = {
                "fact": fact_text,
                "segmentIds": seg_ids,
                "verbatimQuote": verbatim_quote,
                "verified": True,
            }
            if speaker:
                fact_item["speaker"] = speaker
            if ts is not None:
                fact_item["timestampSeconds"] = ts
            key_facts.append(fact_item)
            if len(key_facts) >= 10:
                break

    preliminary_incidents: list[ProceduralIncidentItem] = []
    raw_incidents = parsed.get("preliminaryIncidents")
    if isinstance(raw_incidents, list):
        for entry in raw_incidents[:20]:
            if not isinstance(entry, dict):
                continue
            inc_type = str(entry.get("type") or "").strip().upper()
            if inc_type not in VALID_INCIDENT_TYPES:
                continue
            seg_id = str(entry.get("segmentId") or "").strip().upper()
            if seg_list and seg_id not in valid_ids:
                continue
            seg = segment_by_id.get(seg_id)
            ts = (
                int(round(max(0.0, float(seg.get("startSeconds", 0.0)))))
                if seg is not None
                else 0
            )
            quote = str(
                entry.get("verbatimQuote") or (seg.get("text") if seg else "") or ""
            ).strip()[:400]
            if seg_list and quote and not verify_literal_quote(quote, [seg_id], seg_list):
                quote = str(seg.get("text") if seg else "")[:400]
            inc_item: ProceduralIncidentItem = {
                "type": inc_type,
                "label": INCIDENT_LABEL_BY_TYPE.get(inc_type, inc_type),
                "segmentId": seg_id,
                "timestampSeconds": ts,
                "verbatimQuote": quote,
            }
            if seg and seg.get("speaker"):
                inc_item["speaker"] = str(seg["speaker"])
            preliminary_incidents.append(inc_item)

    result: LegalBedrockAnalysisResult = {
        "promptVersion": PROMPT_VERSION,
        "hearingSummary": hearing_summary,
        "summary": hearing_summary,
        "keyFacts": key_facts,
        "legalTopics": legal_topics,
        "preliminaryIncidents": preliminary_incidents,
    }
    return result, discarded_facts


def analyze_transcript_with_bedrock(
    transcript_text: str,
    plan: str = DEFAULT_PLAN,
    meeting_id: str | None = None,
    segments: list[TranscriptSegment] | None = None,
) -> LegalBedrockAnalysisResult:
    """Envia a transcrição numerada ao Amazon Bedrock (OITIVA_LEGAL_V3), aplica guardrails e coleta telemetria."""
    resolved_plan = normalize_plan(plan)
    system_prompt, user_prompt = build_legal_v3_prompts(
        transcript_text, segments=segments
    )

    candidates = resolve_bedrock_model_candidates(resolved_plan)
    max_tokens = 2048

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
                inferenceConfig={"maxTokens": max_tokens, "temperature": 0.1},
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

    result, discarded_facts = _parse_and_validate_legal_analysis(
        raw_text, segments=segments
    )
    result["aiTelemetry"] = {
        "modelId": used_model_id,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "discardedUnverifiedPromisesCount": discarded_facts,
        "stageTimingsMs": {
            "bedrockMs": bedrock_ms,
        },
    }

    logger.info(
        json.dumps(
            {
                "event": "bedrock_legal_analysis_completed",
                "promptVersion": PROMPT_VERSION,
                "meetingId": meeting_id,
                "plan": resolved_plan,
                "modelId": used_model_id,
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "bedrockMs": bedrock_ms,
                "keyFactsCount": len(result.get("keyFacts", [])),
                "legalTopicsCount": len(result.get("legalTopics", [])),
                "discardedUnverifiedFactsCount": discarded_facts,
            }
        )
    )
    return result


# --------------------------------------------------------------------------- #
# 6. Assinatura HMAC-SHA256 Anti-Replay & Envio do Webhook
# --------------------------------------------------------------------------- #


def _format_notes(summary: str, legal_topics: list[str]) -> str:
    if legal_topics:
        return f"Resumo: {summary}\n\nPalavras-chave: {', '.join(legal_topics)}"
    return f"Resumo: {summary}"


def sign_webhook_payload(
    raw_body: bytes,
    secret: str,
    timestamp: str | None = None,
) -> tuple[str, str]:
    """Assina o webhook com HMAC-SHA256 sobre '{timestamp}.{raw_body}' (anti-replay).

    Retorna (timestamp, hex_digest) para envio nos headers:
        - X-Webhook-Timestamp: <timestamp>
        - X-Webhook-Signature: <hex_digest>
    """
    ts = timestamp if timestamp is not None else str(int(time.time()))
    signing_input = f"{ts}.".encode("utf-8") + raw_body
    signature = hmac.new(
        secret.encode("utf-8"),
        signing_input,
        hashlib.sha256,
    ).hexdigest()
    return ts, signature


def send_webhook(
    source: SourceAudio,
    analysis: LegalBedrockAnalysisResult,
    transcript_segments: list[TranscriptSegment] | None = None,
    procedural_incidents: list[ProceduralIncidentItem] | None = None,
    duration_seconds: int = 0,
) -> None:
    webhook_url = os.environ.get("WEBHOOK_URL", WEBHOOK_URL).strip()
    webhook_secret = os.environ.get("WEBHOOK_SECRET", WEBHOOK_SECRET).strip()

    if not webhook_url:
        raise PipelineAnalysisError("Variável de ambiente WEBHOOK_URL não configurada.")
    if not webhook_secret:
        raise PipelineAnalysisError(
            "Variável de ambiente WEBHOOK_SECRET não configurada."
        )

    hearing_summary = analysis["hearingSummary"]
    legal_topics = analysis.get("legalTopics") or []
    formatted_notes = _format_notes(hearing_summary, legal_topics)
    telemetry = analysis.get("aiTelemetry")

    payload: WebhookPayload = {
        "meetingId": source.meeting_id,
        "status": "COMPLETED",
        "audioUrl": source.s3_uri,
        "promptVersion": PROMPT_VERSION,
        "hearingSummary": hearing_summary,
        "summary": hearing_summary,
        "notes": formatted_notes,
        "keyFacts": analysis.get("keyFacts") or [],
        "legalTopics": legal_topics,
        "proceduralIncidents": procedural_incidents or [],
        "durationSeconds": max(0, int(duration_seconds)),
        "actionItems": [],
    }
    if transcript_segments:
        payload["transcriptSegments"] = transcript_segments
    if telemetry:
        payload["usageMetrics"] = telemetry
        payload["aiTelemetry"] = telemetry

    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    timestamp, signature = sign_webhook_payload(body_bytes, webhook_secret)

    req = urllib.request.Request(
        url=webhook_url,
        data=body_bytes,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-Webhook-Timestamp": timestamp,
            "X-Webhook-Signature": signature,
            "User-Agent": LAMBDA_USER_AGENT,
        },
        method="POST",
    )

    logger.info(
        json.dumps(
            {
                "event": "webhook_dispatch_started",
                "meetingId": source.meeting_id,
                "promptVersion": PROMPT_VERSION,
                "bytes": len(body_bytes),
                "segmentsCount": len(transcript_segments or []),
                "incidentsCount": len(procedural_incidents or []),
            }
        )
    )

    try:
        with urllib.request.urlopen(req, timeout=WEBHOOK_TIMEOUT_SEC) as response:
            status_code = response.getcode()
            logger.info(
                json.dumps(
                    {
                        "event": "webhook_delivered",
                        "meetingId": source.meeting_id,
                        "httpStatus": status_code,
                    }
                )
            )
    except urllib.error.HTTPError as exc:
        raise PipelineAnalysisError(
            f"Falha no webhook HTTP {exc.code}."
        ) from exc
    except urllib.error.URLError as exc:
        raise PipelineAnalysisError(
            f"Erro de conexão ao enviar webhook: {exc.reason}"
        ) from exc


# --------------------------------------------------------------------------- #
# 7. Handler Principal da Lambda
# --------------------------------------------------------------------------- #


def process_audio_record(record: dict[str, Any]) -> str:
    t_total_start = time.monotonic()
    source = parse_audio_record(record)
    plan, _ = get_audio_metadata(source)
    stt_provider = (
        "deepgram_nova2"
        if os.environ.get("DEEPGRAM_API_KEY", DEEPGRAM_API_KEY).strip()
        else "amazon_transcribe"
    )
    logger.info(
        json.dumps(
            {
                "event": "ai_pipeline_started",
                "promptVersion": PROMPT_VERSION,
                "meetingId": source.meeting_id,
                "plan": plan,
                "sttProvider": stt_provider,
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

    deterministic_incidents = detect_procedural_incidents(transcript_segments)
    merged_incidents = merge_procedural_incidents(
        deterministic_incidents,
        analysis.get("preliminaryIncidents"),
    )

    send_webhook(
        source,
        analysis,
        transcript_segments=transcript_segments,
        procedural_incidents=merged_incidents,
        duration_seconds=audio_seconds,
    )
    return source.meeting_id


def extract_s3_records_from_sqs_body(body: str) -> list[dict[str, Any]]:
    try:
        payload = json.loads(body)
    except json.JSONDecodeError as exc:
        raise PipelineAnalysisError("Body SQS não é JSON válido.") from exc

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
                for field in ("plan", "contentType", "meetingId", "userId"):
                    if field not in merged and payload.get(field) is not None:
                        merged[field] = payload[field]
                enriched.append(merged)
        return enriched

    if payload.get("bucket") and (payload.get("key") or payload.get("s3Key")):
        return [payload]

    raise PipelineAnalysisError(
        "Mensagem SQS sem lista 'Records' nem payload direto de áudio."
    )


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
            f"{len(errors)}/{len(records)} registro(s) falharam na análise jurídica."
        )

    return {"status": "ok", "processedMeetings": processed_meetings}
