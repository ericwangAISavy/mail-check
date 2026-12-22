"""OpenAI-compatible model-server contracts; no model or credentials required."""
import json
import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch

import httpx

from mailcheck.config import LLMConfig
from mailcheck.llm.client import LLMClient, LLMError, OllamaBusy, list_models


class OllamaTests(unittest.TestCase):
    def client(self, handler, **kwargs):
        client = LLMClient(base_url="http://vllm:11400/", model="qwen", **kwargs)
        client._client.close()
        client._client = httpx.Client(transport=httpx.MockTransport(handler))
        self.addCleanup(client.close)
        return client

    def test_native_contract(self):
        requests = []
        def reply(request):
            requests.append(request)
            return httpx.Response(200, json={"choices": [{"message": {"content": '{"ok":true}'},
                "finish_reason": "length"}]})
        c = self.client(reply)
        result = c.complete("system", "user", max_tokens=123)
        self.assertEqual(str(requests[0].url), "http://vllm:11400/v1/chat/completions")
        self.assertNotIn("authorization", requests[0].headers)
        body = json.loads(requests[0].content)
        self.assertEqual(body["temperature"], 0.0)
        self.assertEqual(body["max_tokens"], 123)
        self.assertEqual(body["response_format"], {"type": "json_object"})
        self.assertFalse(body["stream"])
        self.assertEqual(result, '{"ok":true}')
        self.assertEqual(result.finish_reason, "length")
        c.complete("s", "u", json_mode=False)
        self.assertNotIn("response_format", json.loads(requests[-1].content))

    def test_config_validation(self):
        self.assertEqual(LLMConfig(base_url=" http://vllm:11400/ ").base_url, "http://vllm:11400")
        self.assertEqual(LLMConfig(timeout_seconds=300).timeout_seconds, 60)
        self.assertEqual(LLMConfig(classification_deadline_seconds=1800).classification_deadline_seconds, 300)
        with self.assertRaises(ValueError):
            LLMConfig(base_url="http://old/v1")

    def test_bad_responses(self):
        for payload in ([], {}, {"error":"model missing"}, {"choices":[{"message":{"content":""}}]},
                        {"choices":[{"message":{"content":12}}]}, {"choices":[]}):
            with self.subTest(payload=payload):
                c = self.client(lambda r: httpx.Response(200, json=payload))
                with self.assertRaises(LLMError):
                    c.complete("s", "u")
        c = self.client(lambda r: httpx.Response(200, text="not JSON"))
        with self.assertRaises(LLMError):
            c.complete("s", "u")

    @patch("mailcheck.llm.client.time.sleep")
    def test_retry_and_errors(self, sleep):
        for status, count in ((404,1), (400,1), (429,1), (503,1)):
            calls = []
            def reply(r):
                calls.append(r)
                return httpx.Response(status, json={"error":"model unavailable"})
            c = self.client(reply, max_retries=3)
            with self.assertRaises(LLMError):
                c.complete("s", "u")
            self.assertEqual(len(calls), count)
        calls = []
        def timeout(r):
            calls.append(r)
            raise httpx.ReadTimeout("timed out", request=r)
        with self.assertRaises(LLMError):
            self.client(timeout, max_retries=2).complete("s", "u")
        self.assertEqual(len(calls), 1)

    def test_ping_checks_health_json(self):
        for content in ('{"ok":false}', '{}', 'not json', '{"ok":1}'):
            c = self.client(lambda r: httpx.Response(200, json={"choices":[{"message":{"content":content}}]}))
            with self.assertRaises(LLMError):
                c.ping()
        def reply(r):
            self.assertEqual(json.loads(r.content)["max_tokens"], 256)
            return httpx.Response(200, json={"choices":[{"message":{"content":'{"ok":true}'}}]})
        self.assertEqual(self.client(reply).ping(), '{"ok":true}')

    def test_factory_uses_all_config(self):
        cfg = LLMConfig(base_url="http://vllm:11400", model="gemma4-26b",
            timeout_seconds=60, temperature=0.3, use_json_mode=False)
        with LLMClient.from_config(cfg) as c:
            self.assertEqual(c.model, "gemma4-26b")
            self.assertEqual(c._client.timeout.read, 60)
            self.assertFalse(c.use_json_mode)

    def test_list_models(self):
        request = httpx.Request("GET", "http://vllm:11400/v1/models")
        with patch("httpx.get", return_value=httpx.Response(200, request=request, json={"data": [
                {"id": "qwen3"}, {"id": "gemma4-26b"}, {"not_id": "skip me"}]})) as get:
            self.assertEqual(list_models("http://vllm:11400/"), ["gemma4-26b", "qwen3"])
            self.assertEqual(get.call_args.args[0], "http://vllm:11400/v1/models")

    def test_list_models_rejects_bad_responses(self):
        request = httpx.Request("GET", "http://vllm:11400/v1/models")
        for response in (httpx.Response(200, text="not json", request=request),
                         httpx.Response(200, json={}, request=request),
                         httpx.Response(200, json={"data": "nope"}, request=request),
                         httpx.Response(503, json={}, request=request)):
            with patch("httpx.get", return_value=response):
                with self.assertRaises(LLMError):
                    list_models("http://vllm:11400")

    def test_requires_model(self):
        c = LLMClient(base_url="http://vllm:11400")
        self.addCleanup(c.close)
        with self.assertRaises(LLMError):
            c.resolve_model()

    def test_cli_and_web_without_keyring(self):
        from tests.web_client import TestClient
        from typer.testing import CliRunner
        from mailcheck import config as cfgmod
        from mailcheck.cli import app, _require_llm
        from mailcheck.web.app import create_app
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(cfgmod, "config_path", return_value=Path(tmp)/"config.toml"), \
             patch.object(cfgmod, "db_path", return_value=Path(tmp)/"mail.db"), \
             patch("keyring.get_password", side_effect=RuntimeError("keyring unavailable")), \
             patch("keyring.set_password", side_effect=RuntimeError("keyring unavailable")):
            cfg = cfgmod.Config(llm=LLMConfig(base_url="http://vllm:11400", model="gemma4-26b"), privacy_ack=True)
            cfgmod.save(cfg)
            _require_llm(cfg)
            result = CliRunner().invoke(app, ["init", "--base-url", "http://vllm:11400/", "--model", "gemma4-26b", "--no-test"])
            self.assertEqual(result.exit_code, 0, result.output)
            with TestClient(create_app()) as web:
                self.assertNotIn("Connect a model to start", web.get("/").text)
                page = web.get("/settings")
                self.assertEqual(page.status_code, 200)
                self.assertNotIn('id="s-token"', page.text)
                saved = web.post("/api/settings", json={"model":"other-model","timeout_seconds":60,
                    "classification_deadline_seconds":300}).json()
                self.assertTrue(saved["ok"], saved)
                self.assertEqual(cfgmod.load().llm.model, "other-model")
                self.assertEqual(cfgmod.load().llm.timeout_seconds, 60)
                bad = web.post("/api/settings", json={"base_url":"http://old/v1"}).json()
                self.assertFalse(bad["ok"])
                self.assertEqual(cfgmod.load().llm.base_url, "http://vllm:11400")

    @patch("mailcheck.llm.client.time.sleep")
    def test_transient_error_recovers(self, sleep):
        calls = []
        def reply(request):
            calls.append(request)
            if len(calls) == 1:
                return httpx.Response(502, json={"error":"temporary gateway error"})
            return httpx.Response(200, json={"choices":[{"message":{"content":"{}"}}]})
        self.assertEqual(self.client(reply).complete("s", "u"), "{}")
        self.assertEqual(len(calls), 2)

    def test_busy_error_is_distinct(self):
        c = self.client(lambda r: httpx.Response(503, json={"error":"busy"}))
        with self.assertRaises(OllamaBusy):
            c.complete("s", "u")

    def test_init_migrates_legacy_config_without_losing_settings(self):
        from typer.testing import CliRunner
        from mailcheck import config as cfgmod
        from mailcheck.cli import app
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(cfgmod, "config_path", return_value=Path(tmp)/"config.toml"):
            path = cfgmod.config_path()
            original = 'privacy_ack = true\n[llm]\nbase_url = "http://old/v1"\nmodel = "old"\n[watch]\nauto_check = false\ninterval_minutes = 23\n[check]\nretain_days = 19\n'
            path.write_text(original, encoding="utf-8")
            result = CliRunner().invoke(app, ["init", "--base-url", "http://vllm:11400", "--no-test"])
            self.assertEqual(result.exit_code, 0, result.output)
            cfg = cfgmod.load()
            self.assertEqual(cfg.llm.base_url, "http://vllm:11400")
            self.assertEqual(cfg.llm.model, "old")
            self.assertEqual(cfg.check.retain_days, 19)
            self.assertEqual(cfg.watch.interval_minutes, 23)
            backups = list(path.parent.glob("config.toml.*.bak"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_text(encoding="utf-8"), original)


if __name__ == "__main__":
    unittest.main()
