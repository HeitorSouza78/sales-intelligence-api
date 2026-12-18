import json
import sys
import types
import unittest
from unittest.mock import MagicMock

# Stub leve de boto3/botocore para rodar testes unitários localmente sem SDK AWS instalado
if "boto3" not in sys.modules:
    boto3_stub = types.ModuleType("boto3")
    boto3_stub.client = MagicMock(return_value=MagicMock())  # type: ignore[attr-defined]
    sys.modules["boto3"] = boto3_stub
if "botocore.exceptions" not in sys.modules:
    botocore_mod = types.ModuleType("botocore")
    exc_mod = types.ModuleType("botocore.exceptions")

    class _BotoCoreError(Exception):
        pass

    class _ClientError(Exception):
        def __init__(self, error_response=None, operation_name=""):
            super().__init__(operation_name)
            self.response = error_response or {}

    exc_mod.BotoCoreError = _BotoCoreError  # type: ignore[attr-defined]
    exc_mod.ClientError = _ClientError  # type: ignore[attr-defined]
    sys.modules["botocore"] = botocore_mod
    sys.modules["botocore.exceptions"] = exc_mod

import lambda_ai_analysis as mod


class TestLambdaAiAnalysisGuardrails(unittest.TestCase):
    def setUp(self) -> None:
        self.segments = mod.assign_segment_ids(
            [
                {
                    "startSeconds": 0.0,
                    "endSeconds": 15.0,
                    "speaker": "Speaker 0",
                    "text": "Olá Mariana, vamos alinhar os detalhes finais da proposta Enterprise.",
                },
                {
                    "startSeconds": 16.0,
                    "endSeconds": 34.0,
                    "speaker": "Speaker 1",
                    "text": "O valor anual de quarenta e oito mil reais está acima do orçamento do trimestre.",
                },
                {
                    "startSeconds": 35.0,
                    "endSeconds": 58.0,
                    "speaker": "Speaker 0",
                    "text": "Garanto o go-live completo em sete dias úteis com conector nativo do HubSpot!",
                },
            ]
        )

    def test_deepgram_url_includes_mip_opt_out(self) -> None:
        self.assertIn("mip_opt_out=true", mod.DEEPGRAM_LISTEN_URL)
        self.assertIn("diarize=true", mod.DEEPGRAM_LISTEN_URL)
        self.assertIn("model=nova-2", mod.DEEPGRAM_LISTEN_URL)
        self.assertIn("punctuate=true", mod.DEEPGRAM_LISTEN_URL)
        self.assertIn("keywords=preposto%3A2", mod.DEEPGRAM_LISTEN_URL)
        self.assertIn("keywords=contradita%3A2", mod.DEEPGRAM_LISTEN_URL)
        self.assertIn("keywords=intrajornada%3A2", mod.DEEPGRAM_LISTEN_URL)

        url_without_kw = mod.build_deepgram_listen_url(enable_legal_keywords=False)
        self.assertIn("mip_opt_out=true", url_without_kw)
        self.assertNotIn("keywords=", url_without_kw)

    def test_detect_procedural_incidents_deterministic(self) -> None:
        hearing_segments = mod.assign_segment_ids(
            [
                {
                    "startSeconds": 12.4,
                    "endSeconds": 18.0,
                    "speaker": "Speaker 1",
                    "text": "Excelência, apresento contradita à testemunha por ser amigo íntimo do sócio.",
                },
                {
                    "startSeconds": 25.0,
                    "endSeconds": 30.0,
                    "speaker": "Speaker 0",
                    "text": "Indefiro a pergunta por ser impertinente ao objeto da lide.",
                },
                {
                    "startSeconds": 31.2,
                    "endSeconds": 36.0,
                    "speaker": "Speaker 2",
                    "text": "Requeiro que conste em ata meus protestos por cerceamento de defesa.",
                },
            ]
        )

        incidents = mod.detect_procedural_incidents(hearing_segments)
        types_found = {inc["type"] for inc in incidents}
        self.assertIn("CONTRADITA", types_found)
        self.assertIn("INDEFERIMENTO_PERGUNTA", types_found)
        self.assertIn("PROTESTO", types_found)
        self.assertIn("CERCEAMENTO_DEFESA", types_found)

        contradita = next(i for i in incidents if i["type"] == "CONTRADITA")
        self.assertEqual(contradita["segmentId"], "S001")
        self.assertEqual(contradita["timestampSeconds"], 12)

    def test_timestamp_resolved_deterministically_from_segment_id(self) -> None:
        raw_json = json.dumps(
            {
                "complianceScore": 88,
                "type": "NEGOTIATION",
                "summary": "Negociação final.",
                "keywords": ["orçamento", "HubSpot", "go-live"],
                "actionItems": [
                    {
                        "type": "TASK",
                        "description": "Enviar minuta contratual",
                        "segmentIds": ["S003"],
                        "timestampSeconds": 9999,  # chute absurdo do LLM deve ser ignorado
                    }
                ],
                "objections": [
                    {
                        "category": "Preço / Orçamento",
                        "objection": "Valor anual acima do orçamento.",
                        "segmentIds": ["S002"],
                        "verbatimQuote": "valor anual de quarenta e oito mil reais esta acima do orcamento",
                        "severity": "HIGH",
                    }
                ],
            }
        )

        result, discarded = mod._parse_and_validate_analysis(raw_json, segments=self.segments)
        self.assertEqual(discarded, 0)
        # Timestamp veio de S003 (35s), nunca 9999s
        self.assertEqual(result["actionItems"][0]["timestampSeconds"], 35)
        self.assertEqual(result["objections"][0]["timestampSeconds"], 16)
        self.assertTrue(result["objections"][0]["verified"])

    def test_verified_promise_approved_and_hallucinated_promise_discarded(self) -> None:
        raw_json = json.dumps(
            {
                "complianceScore": 90,
                "type": "NEGOTIATION",
                "summary": "Fechamento com promessa de prazo.",
                "keywords": ["prazo", "HubSpot", "Enterprise"],
                "actionItems": [],
                "handoffAudit": {
                    "promises": [
                        {
                            "category": "PRAZO",
                            "promise": "Go-live em 7 dias úteis com HubSpot",
                            "segmentIds": ["S003"],
                            # variação de caixa, sem acento e sem pontuação
                            "verbatimQuote": "garanto o go live completo em sete dias uteis com conector nativo do hubspot",
                            "riskLevel": "HIGH",
                            "alertNote": "SLA padrão é 15 dias.",
                        },
                        {
                            "category": "DESCONTO_PRECO",
                            "promise": "Desconto vitalício de 50% alucinado pelo modelo",
                            "segmentIds": ["S003"],
                            "verbatimQuote": "vou te dar cinquenta por cento de desconto vitalicio hoje",
                            "riskLevel": "HIGH",
                        },
                        {
                            "category": "OUTRO",
                            "promise": "Promessa sem segmentId válido",
                            "segmentIds": ["S999"],
                            "verbatimQuote": "garanto o go-live completo",
                            "riskLevel": "MEDIUM",
                        },
                    ],
                    "handoffSummary": "Cliente prioriza HubSpot.",
                },
            }
        )

        result, discarded = mod._parse_and_validate_analysis(raw_json, segments=self.segments)
        promises = result["handoffAudit"]["promises"]
        self.assertEqual(len(promises), 1)
        self.assertEqual(discarded, 2)
        self.assertTrue(promises[0]["verified"])
        self.assertEqual(promises[0]["timestampSeconds"], 35)
        self.assertEqual(promises[0]["segmentIds"], ["S003"])

    def test_detect_audio_content_type_multiformat_for_deepgram(self) -> None:
        self.assertEqual(mod.detect_audio_content_type("meetings/u/m/audio.ogg"), "audio/ogg")
        self.assertEqual(mod.detect_audio_content_type("meetings/u/m/audio.m4a"), "audio/mp4")
        self.assertEqual(mod.detect_audio_content_type("meetings/u/m/audio.opus"), "audio/opus")
        self.assertEqual(mod.detect_audio_content_type("meetings/u/m/audio.wav"), "audio/wav")
        self.assertEqual(mod.detect_audio_content_type("meetings/u/m/audio.mp3"), "audio/mpeg")
        self.assertEqual(mod.detect_audio_content_type("meetings/u/m/audio.webm"), "audio/webm")
        self.assertEqual(
            mod.detect_audio_content_type("meetings/u/m/audio.m4a", "audio/x-m4a"),
            "audio/mp4",
        )

    def test_extract_s3_records_supports_direct_audio_first_sqs_payload(self) -> None:
        direct_body = json.dumps(
            {
                "bucket": "my-bucket",
                "key": "meetings/user-1/meet-1/audio.ogg",
                "meetingId": "meet-1",
                "userId": "user-1",
                "plan": "BASIC",
                "contentType": "audio/ogg",
            }
        )
        records = mod.extract_s3_records_from_sqs_body(direct_body)
        self.assertEqual(len(records), 1)
        source = mod.parse_audio_record(records[0])
        self.assertEqual(source.bucket, "my-bucket")
        self.assertEqual(source.key, "meetings/user-1/meet-1/audio.ogg")
        self.assertEqual(source.meeting_id, "meet-1")
        self.assertEqual(source.content_type, "audio/ogg")


if __name__ == "__main__":
    unittest.main()
