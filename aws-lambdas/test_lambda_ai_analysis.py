import hashlib
import hmac
import json
import os
import sys
import types
import unittest
from unittest.mock import MagicMock, patch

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


class TestOitivaLegalLambdaV3(unittest.TestCase):
    def setUp(self) -> None:
        self.segments = mod.assign_segment_ids(
            [
                {
                    "startSeconds": 0.0,
                    "endSeconds": 14.0,
                    "speaker": "Speaker 0",
                    "text": "Aberta a audiência de instrução no TRT-15. Ouviremos o preposto da reclamada.",
                },
                {
                    "startSeconds": 15.0,
                    "endSeconds": 33.0,
                    "speaker": "Speaker 1",
                    "text": "O sistema de ponto travava às dezoito horas, mas a equipe continuava fechando o caixa até dezenove e trinta.",
                },
                {
                    "startSeconds": 34.0,
                    "endSeconds": 50.0,
                    "speaker": "Speaker 2",
                    "text": "Excelência, apresento contradita à testemunha por ser amigo íntimo do sócio e registro meus protestos em ata.",
                },
            ]
        )

    def test_deepgram_url_preserves_mip_opt_out_and_16_legal_keywords(self) -> None:
        self.assertEqual(len(mod.DEEPGRAM_LEGAL_KEYWORDS), 16)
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

    def test_legal_v3_prompt_has_zero_sales_fields_and_requires_legal_schema(self) -> None:
        sys_prompt, usr_prompt = mod.build_legal_v3_prompts(
            "texto base", segments=self.segments
        )
        combined = f"{sys_prompt}\n{usr_prompt}"
        for forbidden in (
            "dealHealth",
            "whatsappKit",
            "coachingRewrites",
            "handoffAudit",
            "mutualActionPlan",
            "sellerTalkPercent",
            "objections",
            "complianceScore",
        ):
            self.assertNotIn(forbidden, combined)

        for required in (
            "hearingSummary",
            "keyFacts",
            "legalTopics",
            "preliminaryIncidents",
            "verbatimQuote",
            "segmentIds",
        ):
            self.assertIn(required, combined)

    def test_parse_legal_analysis_verifies_key_facts_and_discards_hallucinations(self) -> None:
        raw_json = json.dumps(
            {
                "hearingSummary": "Audiência de instrução trabalhista no TRT-15 sobre jornada e contradita de testemunha.",
                "keyFacts": [
                    {
                        "fact": "Preposto admitiu fechamento de caixa após trava do ponto às 18h.",
                        "speaker": "Speaker 1",
                        "segmentIds": ["S002"],
                        "verbatimQuote": "sistema de ponto travava as dezoito horas mas a equipe continuava fechando o caixa",
                    },
                    {
                        "fact": "Fato alucinado sem base na transcrição",
                        "speaker": "Speaker 1",
                        "segmentIds": ["S002"],
                        "verbatimQuote": "pagamos adicional noturno de duzentos por cento em dinheiro vivo",
                    },
                ],
                "legalTopics": ["horas extras", "controle de ponto", "contradita"],
                "preliminaryIncidents": [
                    {
                        "type": "CONTRADITA",
                        "segmentId": "S003",
                        "verbatimQuote": "apresento contradita a testemunha",
                    }
                ],
            }
        )

        result, discarded = mod._parse_and_validate_legal_analysis(
            raw_json, segments=self.segments
        )
        self.assertEqual(result["promptVersion"], "OITIVA_LEGAL_V3")
        self.assertEqual(discarded, 1)
        self.assertEqual(len(result["keyFacts"]), 1)
        self.assertEqual(result["keyFacts"][0]["timestampSeconds"], 15)
        self.assertTrue(result["keyFacts"][0]["verified"])
        self.assertEqual(
            result["legalTopics"], ["horas extras", "controle de ponto", "contradita"]
        )
        self.assertNotIn("dealHealth", result)
        self.assertNotIn("whatsappKit", result)
        self.assertNotIn("coachingRewrites", result)

    def test_detect_and_merge_procedural_incidents(self) -> None:
        det = mod.detect_procedural_incidents(self.segments)
        types_found = {inc["type"] for inc in det}
        self.assertIn("CONTRADITA", types_found)
        self.assertIn("PROTESTO", types_found)
        self.assertIn("SUSPEICAO_IMPEDIMENTO", types_found)

        merged = mod.merge_procedural_incidents(
            det,
            [
                {
                    "type": "CONTRADITA",
                    "label": "Contradita de Testemunha",
                    "segmentId": "S003",
                    "timestampSeconds": 34,
                    "verbatimQuote": "contradita",
                }
            ],
        )
        contraditas = [i for i in merged if i["type"] == "CONTRADITA"]
        self.assertEqual(len(contraditas), 1)

    def test_hmac_anti_replay_signature_and_webhook_headers(self) -> None:
        secret = "super-secret-oitiva-key"
        raw_body = b'{"meetingId":"11111111-1111-4111-8111-111111111111"}'
        ts, sig = mod.sign_webhook_payload(raw_body, secret, timestamp="1734540000")

        expected = hmac.new(
            secret.encode("utf-8"),
            b"1734540000." + raw_body,
            hashlib.sha256,
        ).hexdigest()
        self.assertEqual(ts, "1734540000")
        self.assertEqual(sig, expected)

        source = mod.SourceAudio(
            bucket="bucket-oitiva",
            key="meetings/u1/11111111-1111-4111-8111-111111111111/audio.mp3",
            user_id="u1",
            meeting_id="11111111-1111-4111-8111-111111111111",
        )
        analysis: mod.LegalBedrockAnalysisResult = {
            "promptVersion": "OITIVA_LEGAL_V3",
            "hearingSummary": "Resumo factual da audiência.",
            "summary": "Resumo factual da audiência.",
            "keyFacts": [],
            "legalTopics": ["horas extras"],
            "preliminaryIncidents": [],
            "aiTelemetry": {"modelId": "amazon.nova-lite-v1:0", "inputTokens": 120, "outputTokens": 60},
        }

        captured_req = {}

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def getcode(self):
                return 200

            def read(self):
                return b'{"meetingId":"11111111-1111-4111-8111-111111111111"}'

        def _fake_urlopen(req, timeout=15):
            captured_req["req"] = req
            return _FakeResp()

        with patch.dict(
            os.environ,
            {
                "WEBHOOK_URL": "https://api.oitiva.test/meetings/webhook/aws",
                "WEBHOOK_SECRET": secret,
            },
        ), patch("urllib.request.urlopen", side_effect=_fake_urlopen):
            mod.send_webhook(
                source,
                analysis,
                transcript_segments=self.segments,
                procedural_incidents=[],
                duration_seconds=50,
            )

        req = captured_req["req"]
        headers = {k.lower(): v for k, v in req.header_items()}
        self.assertEqual(headers.get("user-agent"), "Oitiva-Lambda/3.0")
        self.assertNotIn("x-webhook-secret", headers)
        self.assertIn("x-webhook-timestamp", headers)
        self.assertIn("x-webhook-signature", headers)

        sent_ts = headers["x-webhook-timestamp"]
        sent_sig = headers["x-webhook-signature"]
        recomputed = hmac.new(
            secret.encode("utf-8"),
            f"{sent_ts}.".encode("utf-8") + req.data,
            hashlib.sha256,
        ).hexdigest()
        self.assertEqual(sent_sig, recomputed)

        sent_payload = json.loads(req.data.decode("utf-8"))
        self.assertEqual(sent_payload["promptVersion"], "OITIVA_LEGAL_V3")
        self.assertEqual(sent_payload["hearingSummary"], "Resumo factual da audiência.")
        self.assertEqual(sent_payload["durationSeconds"], 50)
        self.assertNotIn("dealHealth", sent_payload)
        self.assertNotIn("whatsappKit", sent_payload)
        self.assertNotIn("coachingRewrites", sent_payload)


if __name__ == "__main__":
    unittest.main()
