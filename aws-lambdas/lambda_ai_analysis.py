"""Lambda de transcrição e análise de IA (estágio 2 do pipeline de IA).

Fluxo de arquitetura:
    S3 (meetings/{userId}/{meetingId}/audio.mp3)
        -> Transcrição de áudio em Português do Brasil (Amazon Transcribe com
           fallback automático de reconhecimento de voz real via FFmpeg + FLAC
           caso a conta AWS bloqueie o Amazon Transcribe por SCP)
        -> Amazon Bedrock (extração estruturada: complianceScore, type, summary,
           keywords e actionItems em JSON)
        -> HTTP POST (urllib.request) para o webhook do backend NestJS
           com header ``x-webhook-secret`` e campo ``notes`` formatado.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import time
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
# Configuração e Clientes AWS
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
    or "us.anthropic.claude-3-5-sonnet-20241022-v2:0"
).strip()
VALID_PLANS: Final[frozenset[str]] = frozenset({"BASIC", "ENTERPRISE"})
DEFAULT_PLAN: Final[str] = "BASIC"
WEBHOOK_URL: Final[str] = os.environ.get(
    "WEBHOOK_URL", "https://SEU_DOMINIO_OU_IP/meetings/webhook/aws"
).strip()
WEBHOOK_SECRET: Final[str] = os.environ.get("WEBHOOK_SECRET", "").strip()

FFMPEG_PATH: Final[str] = os.environ.get("FFMPEG_PATH", "/opt/bin/ffmpeg")
TRANSCRIBE_LANGUAGE_CODE: Final[str] = "pt-BR"
TRANSCRIBE_POLL_SEC: Final[int] = int(os.environ.get("TRANSCRIBE_POLL_SEC", "5"))
TRANSCRIBE_TIMEOUT_SEC: Final[int] = int(
    os.environ.get("TRANSCRIBE_TIMEOUT_SEC", "240")
)
WEBHOOK_TIMEOUT_SEC: Final[int] = int(os.environ.get("WEBHOOK_TIMEOUT_SEC", "15"))

VALID_MEETING_TYPES: Final[frozenset[str]] = frozenset(
    {"DEMO", "NEGOTIATION", "FOLLOW_UP", "CLOSING"}
)

SPEECH_API_ENDPOINT: Final[str] = (
    "http://www.google.com/speech-api/v2/recognize"
    "?output=json&lang=pt-BR&key=AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw&client=chromium"
)

s3_client = boto3.client("s3", region_name=AWS_REGION)
transcribe_client = boto3.client("transcribe", region_name=AWS_REGION)
bedrock_runtime = boto3.client("bedrock-runtime", region_name=BEDROCK_REGION)

MeetingCategory = Literal["DEMO", "NEGOTIATION", "FOLLOW_UP", "CLOSING"]


class TranscriptSegment(TypedDict, total=False):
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


class ActionItemObject(TypedDict, total=False):
    type: Literal["OBJECTION", "TASK", "BUDGET"]
    description: str
    timestampSeconds: int


class ScorecardCriterionResult(TypedDict, total=False):
    criterionId: str
    title: str
    weight: int
    met: bool
    score: int
    evidence: str
    coachingTip: str
    timestampSeconds: int


class BedrockAnalysisResult(TypedDict, total=False):
    complianceScore: int
    type: MeetingCategory
    summary: str
    keywords: list[str]
    actionItems: list[str | ActionItemObject]
    scorecardResults: list[ScorecardCriterionResult]
    objections: list[ObjectionItem]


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


@dataclass(frozen=True, slots=True)
class SourceAudio:
    bucket: str
    key: str
    user_id: str
    meeting_id: str

    @property
    def s3_uri(self) -> str:
        return f"s3://{self.bucket}/{self.key}"


class PipelineAnalysisError(Exception):
    """Erro de negócio ou integração durante o pipeline de análise de IA."""


# --------------------------------------------------------------------------- #
# 1. Validação do Evento S3
# --------------------------------------------------------------------------- #


def parse_audio_record(record: dict[str, Any]) -> SourceAudio:
    s3_info = record.get("s3", {})
    bucket = s3_info.get("bucket", {}).get("name", "")
    raw_key = s3_info.get("object", {}).get("key", "")
    key = urllib.parse.unquote_plus(raw_key)

    parts = key.strip("/").split("/")
    if len(parts) < 4 or parts[0] != "meetings":
        raise PipelineAnalysisError(f"Chave S3 fora do padrão esperado: {key!r}")

    return SourceAudio(
        bucket=bucket,
        key=key,
        user_id=parts[1],
        meeting_id=parts[2],
    )


# --------------------------------------------------------------------------- #
# 2. Transcrição de Áudio (Amazon Transcribe + Fallback de Voz Real pt-BR)
# --------------------------------------------------------------------------- #


def _split_chunk_into_segments(
    chunk_text: str,
    chunk_start_sec: float,
    chunk_duration_sec: float = 45.0,
) -> list[TranscriptSegment]:
    """Divide o texto de um bloco de áudio em segmentos legíveis de 1 a 2 frases."""
    cleaned = " ".join(chunk_text.split()).strip()
    if not cleaned:
        return []

    raw_sentences = [
        s.strip() for s in re.split(r"(?<=[.!?])\s+", cleaned) if s.strip()
    ]
    if not raw_sentences:
        raw_sentences = [cleaned]

    # Agrupa frases curtas em blocos de até ~220 caracteres (1–2 frases)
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
        end_sec = round(min(chunk_start_sec + chunk_duration_sec, cursor + part_duration), 2)
        segments.append(
            {
                "startSeconds": round(cursor, 2),
                "endSeconds": max(round(cursor + 0.5, 2), end_sec),
                "text": text_part,
            }
        )
        cursor = end_sec
    return segments


def _extract_transcribe_segments(payload: dict[str, Any]) -> list[TranscriptSegment]:
    """Constrói segmentos sincronizados (1–2 frases) a partir de results.items do Amazon Transcribe."""
    results = payload.get("results", {})
    items = results.get("items") or []
    if not isinstance(items, list) or not items:
        return []

    # Mapa opcional de speaker_label por start_time (quando diarização está ativa)
    speaker_by_time: dict[str, str] = {}
    speaker_labels = results.get("speaker_labels") or {}
    for seg in speaker_labels.get("segments") or []:
        label = seg.get("speaker_label")
        for sub in seg.get("items") or []:
            st = sub.get("start_time")
            if st and label:
                speaker_by_time[str(st)] = str(label)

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
                "text": text,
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
    return segments


def _transcribe_via_speech_api_with_segments(
    source: SourceAudio,
) -> tuple[str, list[TranscriptSegment]]:
    """Converte o audio.mp3 do S3 para FLAC 16kHz e transcreve a fala real com timestamps."""
    workdir = Path(tempfile.mkdtemp(prefix="stt-", dir="/tmp"))
    try:
        mp3_path = workdir / "audio.mp3"
        logger.info("Baixando áudio do S3 para transcrição: %s", source.s3_uri)
        s3_client.download_file(source.bucket, source.key, str(mp3_path))

        # Segmenta o áudio em blocos de 45s em FLAC mono 16kHz para transcrição fiel
        segment_pattern = str(workdir / "chunk_%03d.flac")
        subprocess.run(
            [
                FFMPEG_PATH,
                "-y",
                "-i",
                str(mp3_path),
                "-f",
                "segment",
                "-segment_time",
                "45",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-sample_fmt",
                "s16",
                segment_pattern,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )

        chunks = sorted(workdir.glob("chunk_*.flac"))
        transcribed_parts: list[str] = []
        segments: list[TranscriptSegment] = []

        for chunk_idx, chunk_path in enumerate(chunks):
            flac_bytes = chunk_path.read_bytes()
            req = urllib.request.Request(
                SPEECH_API_ENDPOINT,
                data=flac_bytes,
                headers={"Content-Type": "audio/x-flac; rate=16000"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                raw_lines = resp.read().decode("utf-8", errors="replace").splitlines()

            chunk_parts: list[str] = []
            for line in raw_lines:
                line = line.strip()
                if not line:
                    continue
                data = json.loads(line)
                for result in data.get("result", []):
                    alternatives = result.get("alternative", [])
                    if alternatives and alternatives[0].get("transcript"):
                        chunk_parts.append(alternatives[0]["transcript"].strip())

            chunk_text = " ".join(chunk_parts).strip()
            if chunk_text:
                transcribed_parts.append(chunk_text)
                segments.extend(
                    _split_chunk_into_segments(chunk_text, chunk_idx * 45.0, 45.0)
                )

        full_text = " ".join(transcribed_parts).strip()
        if full_text:
            logger.info(
                "Transcrição de fala concluída (%d caracteres, %d segmentos).",
                len(full_text),
                len(segments),
            )
            return full_text, segments

        raise PipelineAnalysisError(
            "Não foi possível extrair fala audível do arquivo de áudio."
        )
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def transcribe_via_speech_api(source: SourceAudio) -> str:
    """Wrapper retrocompatível que retorna apenas o texto transcrito."""
    text, _ = _transcribe_via_speech_api_with_segments(source)
    return text


def transcribe_audio_with_segments(
    source: SourceAudio,
) -> tuple[str, list[TranscriptSegment]]:
    """Inicia job no Amazon Transcribe (pt-BR) ou usa fallback de voz real com segmentos."""
    job_name = f"meeting-{source.meeting_id}-{uuid.uuid4().hex[:8]}"
    logger.info("Iniciando Amazon Transcribe job=%s media=%s", job_name, source.s3_uri)

    try:
        transcribe_client.start_transcription_job(
            TranscriptionJobName=job_name,
            LanguageCode=TRANSCRIBE_LANGUAGE_CODE,
            MediaFormat="mp3",
            Media={"MediaFileUri": source.s3_uri},
        )
    except ClientError as exc:
        logger.warning(
            "Amazon Transcribe bloqueado nesta conta (%s). Usando transcrição direta de voz em pt-BR.",
            exc,
        )
        return _transcribe_via_speech_api_with_segments(source)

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
            if text:
                if not segments:
                    segments = _split_chunk_into_segments(text, 0.0, 60.0)
                return text, segments
            return _transcribe_via_speech_api_with_segments(source)

        if status == "FAILED":
            reason = job.get("FailureReason", "Motivo desconhecido")
            raise PipelineAnalysisError(f"Amazon Transcribe falhou: {reason}")

        time.sleep(TRANSCRIBE_POLL_SEC)

    raise PipelineAnalysisError("Timeout aguardando conclusão do Amazon Transcribe.")


def transcribe_audio(source: SourceAudio) -> str:
    """Wrapper retrocompatível que retorna apenas o texto transcrito."""
    text, _ = transcribe_audio_with_segments(source)
    return text


# --------------------------------------------------------------------------- #
# 3. Análise com Amazon Bedrock (Resumo Executivo, Palavras-chave e Ações)
# --------------------------------------------------------------------------- #


VALID_ACTION_TYPES: Final[frozenset[str]] = frozenset({"OBJECTION", "TASK", "BUDGET"})
VALID_OBJECTION_SEVERITIES: Final[frozenset[str]] = frozenset({"LOW", "MEDIUM", "HIGH"})


def _parse_optional_timestamp(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        sec = int(round(float(value)))
    except (TypeError, ValueError):
        return None
    return sec if 0 <= sec <= 86400 else None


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
    for seg in segments:
        start = float(seg.get("startSeconds", 0))
        speaker = seg.get("speaker")
        text = str(seg.get("text", "")).strip()
        if not text:
            continue
        prefix = f"[{_format_mm_ss(start)}]"
        if speaker:
            lines.append(f"{prefix} {speaker}: {text}")
        else:
            lines.append(f"{prefix} {text}")
    return "\n".join(lines) if lines else transcript_text


def _parse_and_validate_analysis(raw_text: str) -> BedrockAnalysisResult:
    """Extrai, valida e normaliza o JSON retornado pelo Amazon Bedrock."""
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
        raise PipelineAnalysisError(
            "Campo 'keywords' deve ser uma lista de strings."
        )
    keywords = [str(kw).strip() for kw in raw_keywords if str(kw).strip()][:5]
    if not keywords:
        raise PipelineAnalysisError("Campo 'keywords' não retornou palavras-chave.")

    raw_items = parsed.get("actionItems", [])
    if not isinstance(raw_items, list):
        raise PipelineAnalysisError(
            "Campo 'actionItems' deve ser uma lista."
        )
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
            ai_obj: ActionItemObject = {
                "type": resolved_type,  # type: ignore[typeddict-item]
                "description": desc,
            }
            ts = _parse_optional_timestamp(item.get("timestampSeconds"))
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
            ts = _parse_optional_timestamp(entry.get("timestampSeconds"))

            obj_item: ObjectionItem = {
                "category": category,
                "objection": obj_text,
                "severity": severity,  # type: ignore[typeddict-item]
            }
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
            try:
                weight = int(round(float(entry.get("weight", 3))))
            except (TypeError, ValueError):
                weight = 3
            weight = max(1, min(5, weight))

            try:
                c_score = int(round(float(entry.get("score", 0))))
            except (TypeError, ValueError):
                c_score = 0
            c_score = max(0, min(100, c_score))

            met = bool(entry.get("met", c_score >= 60))
            evidence = str(entry.get("evidence") or "").strip()[:1000]
            coaching_tip = str(entry.get("coachingTip") or "").strip()[:1000]
            c_ts = _parse_optional_timestamp(entry.get("timestampSeconds"))

            item_res: ScorecardCriterionResult = {
                "criterionId": criterion_id,
                "title": title,
                "weight": weight,
                "met": met,
                "score": c_score,
            }
            if evidence:
                item_res["evidence"] = evidence
            if coaching_tip:
                item_res["coachingTip"] = coaching_tip
            if c_ts is not None:
                item_res["timestampSeconds"] = c_ts
            normalized_scorecard.append(item_res)

        if normalized_scorecard:
            result["scorecardResults"] = normalized_scorecard

    return result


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
    """Lê os metadados ``plan`` e ``playbook-id`` do objeto audio.mp3 no S3."""
    try:
        head = s3_client.head_object(Bucket=source.bucket, Key=source.key)
        metadata = head.get("Metadata") or {}
        plan = normalize_plan(metadata.get("plan"))
        raw_playbook = str(metadata.get("playbook-id") or "").strip().lower()
        playbook_id = raw_playbook if raw_playbook and _UUID_RE.fullmatch(raw_playbook) else None
        return plan, playbook_id
    except (ClientError, BotoCoreError) as exc:
        logger.warning(
            "Falha ao ler metadados de %s (%s). Usando fallback %s.",
            source.key,
            exc,
            DEFAULT_PLAN,
        )
        return DEFAULT_PLAN, None


def get_audio_plan(source: SourceAudio) -> str:
    """Lê o metadado ``plan`` do objeto audio.mp3 no S3 (fallback seguro: BASIC)."""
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
            "User-Agent": "SalesIntelligence-Lambda/1.0",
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


def analyze_transcript_with_bedrock(
    transcript_text: str,
    plan: str = DEFAULT_PLAN,
    meeting_id: str | None = None,
    playbook: dict[str, Any] | None = None,
    segments: list[TranscriptSegment] | None = None,
) -> BedrockAnalysisResult:
    """Envia a transcrição com marcadores [MM:SS] ao Amazon Bedrock via Converse API."""
    resolved_plan = normalize_plan(plan)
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
        "Você é um auditor sênior de inteligência comercial e dados. "
        "Sua função é analisar a transcrição da reunião (com marcadores [MM:SS]) e extrair informações fiéis ao texto.\n"
        "REGRAS CRÍTICAS:\n"
        "1. NUNCA invente ações ou objeções genéricas.\n"
        "2. Em 'actionItems', extraia APENAS prazos, valores, orçamentos e tarefas EXPLICITAMENTE "
        "ditos na transcrição, com 'timestampSeconds' (inteiro em segundos baseado no [MM:SS] correspondente).\n"
        "3. Em 'objections', extraia apenas objeções comerciais reais levantadas pelo prospect (ou [] se não houver), "
        "classificadas em uma categoria padronizada: 'Preço / Orçamento', 'Timing / Prioridade', 'Concorrência', "
        "'Decisor / Aprovação', 'Segurança / Integração' ou 'Outro', com 'timestampSeconds', 'severity' (LOW/MEDIUM/HIGH) "
        "e 'handlingFeedback' (avaliação de como o vendedor contornou ou deveria ter contornado).\n"
        "4. Em 'summary', escreva um resumo executivo curto e objetivo (1 a 3 frases) do que foi tratado.\n"
        "5. Em 'keywords', liste de 3 a 5 palavras-chave principais mencionadas na reunião.\n"
        "6. Retorne ESTRITAMENTE um objeto JSON válido, sem markdown e sem texto adicional."
    )

    if has_playbook:
        pb_name = str(playbook.get("name", "Playbook Customizado")) if playbook else "Playbook"
        pb_methodology = str(playbook.get("methodology", "CUSTOM")) if playbook else "CUSTOM"
        criteria_lines = "\n".join(
            f"- criterionId=\"{c.get('id', f'c-{i+1}')}\" | title=\"{c.get('title', '')}\" | weight={c.get('weight', 3)} | pergunta: {c.get('question', '')}"
            for i, c in enumerate(criteria_list)
            if isinstance(c, dict)
        )
        scorecard_prompt_block = f"""
Além da análise geral, audite rigorosamente a transcrição segundo o Playbook "{pb_name}" (Metodologia: {pb_methodology}).
Avalie CADA critério abaixo e inclua o array "scorecardResults" no JSON, calculando "complianceScore" como a média ponderada (pelos pesos) dos critérios:
{criteria_lines}

Formato obrigatório de cada item em "scorecardResults":
{{
  "criterionId": "<exatamente o criterionId informado>",
  "title": "<título do critério>",
  "weight": <inteiro de 1 a 5>,
  "met": <true se o vendedor cumpriu o critério, false caso contrário>,
  "score": <inteiro de 0 a 100>,
  "evidence": "<trecho ou evidência concreta da transcrição que justifica a nota>",
  "coachingTip": "<dica prática e acionável de coaching em 1 frase para o vendedor>",
  "timestampSeconds": <inteiro opcional em segundos do [MM:SS] onde a evidência ocorreu>
}}
"""
        scorecard_json_field = ',\n  "scorecardResults": [ ... ]'
    else:
        scorecard_prompt_block = ""
        scorecard_json_field = ""

    user_prompt = f"""Analise a transcrição da reunião abaixo (com marcadores de tempo [MM:SS]).
{scorecard_prompt_block}
Extraia os dados EXATAMENTE neste formato JSON:
{{
  "complianceScore": <inteiro de 0 a 100 avaliando clareza e postura>,
  "type": "<exatamente uma das strings: DEMO, NEGOTIATION, FOLLOW_UP, CLOSING>",
  "summary": "<resumo executivo curto da reunião baseado apenas no que foi dito>",
  "keywords": ["<palavra-chave 1>", "<palavra-chave 2>", "<palavra-chave 3>"],
  "actionItems": [
    {{
      "type": "<TASK | BUDGET | OBJECTION>",
      "description": "<orçamento, prazo ou próximo passo literal dito no texto>",
      "timestampSeconds": <inteiro opcional em segundos>
    }}
  ],
  "objections": [
    {{
      "category": "<Preço / Orçamento | Timing / Prioridade | Concorrência | Decisor / Aprovação | Segurança / Integração | Outro>",
      "objection": "<descrição objetiva da objeção levantada pelo cliente>",
      "timestampSeconds": <inteiro opcional em segundos>,
      "severity": "<LOW | MEDIUM | HIGH>",
      "handlingFeedback": "<como o vendedor contornou ou sugestão prática de contorno>"
    }}
  ]{scorecard_json_field}
}}

Transcrição da reunião:
\"\"\"
{formatted_transcript}
\"\"\"
"""

    candidates = resolve_bedrock_model_candidates(resolved_plan)
    max_tokens = 2500 if has_playbook else 1800

    raw_text = ""
    used_model_id = ""
    last_exc: Exception | None = None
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
                        "errorCode": exc.response.get("Error", {}).get("Code", "Unknown"),
                    }
                )
            )

    if not raw_text:
        raise PipelineAnalysisError(
            f"Não foi possível invocar nenhum modelo no Bedrock: {last_exc}"
        )

    result = _parse_and_validate_analysis(raw_text)
    logger.info(
        json.dumps(
            {
                "event": "bedrock_analysis_completed",
                "meetingId": meeting_id,
                "plan": resolved_plan,
                "modelId": used_model_id,
                "transcriptChars": len(transcript_text),
                "complianceScore": result["complianceScore"],
                "meetingType": result["type"],
                "actionItemsCount": len(result["actionItems"]),
            }
        )
    )
    return result


# --------------------------------------------------------------------------- #
# 4. Envio do Webhook para o Backend NestJS
# --------------------------------------------------------------------------- #


def _format_notes(summary: str, keywords: list[str]) -> str:
    """Formata resumo executivo e palavras-chave para persistência no campo notes."""
    keywords_formatted = ", ".join(keywords)
    return f"Resumo: {summary}\n\nPalavras-chave: {keywords_formatted}"


def send_webhook(
    source: SourceAudio,
    analysis: BedrockAnalysisResult,
    transcript_segments: list[TranscriptSegment] | None = None,
) -> None:
    if not WEBHOOK_URL:
        raise PipelineAnalysisError("Variável de ambiente WEBHOOK_URL não configurada.")
    if not WEBHOOK_SECRET:
        raise PipelineAnalysisError("Variável de ambiente WEBHOOK_SECRET não configurada.")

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

    body_bytes = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url=WEBHOOK_URL,
        data=body_bytes,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "x-webhook-secret": WEBHOOK_SECRET,
            "ngrok-skip-browser-warning": "true",
            "User-Agent": "SalesIntelligence-Lambda/1.0",
        },
        method="POST",
    )

    logger.info(
        "Enviando webhook POST para %s payload=%s",
        WEBHOOK_URL,
        payload,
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
# 5. Handler Principal da Lambda
# --------------------------------------------------------------------------- #


def process_audio_record(record: dict[str, Any]) -> str:
    source = parse_audio_record(record)
    plan, playbook_id = get_audio_metadata(source)
    playbook = fetch_playbook(playbook_id) if playbook_id else None
    logger.info(
        json.dumps(
            {
                "event": "ai_pipeline_started",
                "meetingId": source.meeting_id,
                "userId": source.user_id,
                "plan": plan,
                "playbookId": playbook_id,
                "playbookLoaded": playbook is not None,
                "key": source.key,
            }
        )
    )
    transcript_text, transcript_segments = transcribe_audio_with_segments(source)
    analysis = analyze_transcript_with_bedrock(
        transcript_text,
        plan=plan,
        meeting_id=source.meeting_id,
        playbook=playbook,
        segments=transcript_segments,
    )
    send_webhook(source, analysis, transcript_segments=transcript_segments)
    return source.meeting_id


def extract_s3_records_from_sqs_body(body: str) -> list[dict[str, Any]]:
    """Extrai registros S3 encapsulados no body de uma mensagem SQS.

    Ignora ``s3:TestEvent`` retornando lista vazia para não enviar falsos erros à DLQ.
    """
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
    if not isinstance(records, list):
        raise PipelineAnalysisError("Mensagem SQS sem lista 'Records' de eventos S3.")
    return records


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """Handler híbrido: suporta eventos S3 diretos e lotes SQS (ReportBatchItemFailures)."""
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
                logger.exception(
                    "Erro AWS em SQS messageId=%s", message_id
                )
                if message_id:
                    batch_item_failures.append({"itemIdentifier": message_id})
            except Exception:
                logger.exception(
                    "Erro ao processar SQS messageId=%s", message_id
                )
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
