import json
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

import httpx
import pytest
from ag_ui.core import RunAgentInput
from pydantic import ValidationError

from app.api.chat import _ag_ui_web_search_fields
from app.chat.contracts import ChatMessageIn
from app.chat.run_recovery import RunRecovery, resolve_run_resume
from app.config import Settings
from app.research.options import SearchRequest
from app.research.search import public_search_capabilities, validate_search_options
from app.research.tavily import TavilySearchClient
from app.research.web import AgentSearchClient, WebResearchError
from app.search_options import WebSearchOptions, normalize_web_search_options, web_search_options_from_payload
from app.tools import SearchPublicWebTool, ToolContext
from app.tools.search_public_web import clear_web_search_cache, compact_web_data


def test_excerpt_locates_verbatim_passage_beyond_page_navigation():
    passage = "开放时间为每周二至周日上午九点至下午五点。"
    body = "导航菜单" * 200 + passage + "请提前预约。"
    data = compact_web_data({"sources": [{"url": "https://example.org/", "snippet": passage, "content": body}],
                             "evidence": []})
    excerpt = data["sources"][0]["evidence_excerpt"]
    assert passage in excerpt and excerpt in body and len(excerpt) <= 400
    unmatched = compact_web_data({"sources": [{"url": "https://example.org/", "snippet": "不同的概括", "content": body}],
                                  "evidence": []})
    assert "evidence_excerpt" not in unmatched["sources"][0]


def test_filters_round_trip_and_reconnect():
    legacy = web_search_options_from_payload({"web_search": True})
    assert (legacy.strategy, legacy.time_range, legacy.model_dump()["include_domains"]) == ("auto", None, [])
    forwarded = RunAgentInput.model_validate({
        "threadId": "1", "runId": "test", "state": {}, "messages": [], "tools": [], "context": [],
        "forwardedProps": {"webSearch": True, "webSearchStrategy": "required", "webSearchTimeRange": "week",
                           "webSearchIncludeDomains": [" Example.COM ", "example.com", "docs.example.org"]},
    })
    payload = ChatMessageIn(content="查询资料", **_ag_ui_web_search_fields(forwarded))
    with patch("app.chat.run_recovery.load_run_snapshot", return_value=None):
        options = resolve_run_resume(payload, 1, "tuantuan", None, RunRecovery(None, None, None, False)).search_options
    assert options.strategy == "required" and options.time_range == "week"
    assert options.model_dump()["include_domains"] == ["example.com", "docs.example.org"]
    assert web_search_options_from_payload({"web_search_options": options.model_dump()}) == options
    assert normalize_web_search_options(base=options) == options
    cleared = normalize_web_search_options(base=options, strategy="auto", time_range=None, include_domains=[])
    assert cleared == legacy
    recovery = RunRecovery({"status": "interrupted", "web_search_options": options}, None, None, False)
    reset = ChatMessageIn(content="继续", web_search=True, web_search_time_range=None, web_search_include_domains=[])
    assert resolve_run_resume(reset, 1, "tuantuan", None, recovery).search_options == options


@pytest.mark.parametrize("value", ["", "localhost", "127.0.0.1", "foo.internal", "*.org", "a..com", "-a.com",
                                   "https://a.com", "a.com:443", "a.com/b", "a@b.com", "a" * 64 + ".com"])
def test_invalid_site_fails_closed(value):
    with pytest.raises(ValidationError):
        ChatMessageIn(content="问题", web_search_include_domains=[value])
    assert not web_search_options_from_payload({"web_search": True, "web_search_include_domains": [value]}).enabled


@pytest.mark.parametrize("field", ["web_search_strategy", "web_search_include_domains"])
def test_malformed_history_does_not_widen_search(field):
    assert not web_search_options_from_payload({"web_search": True, field: None}).enabled


def test_invalid_time_and_strategy():
    for fields in ({"web_search_strategy": "always"}, {"web_search_time_range": "hour"}):
        with pytest.raises(ValidationError):
            ChatMessageIn(content="问题", **fields)


class SearchFilterTest(unittest.IsolatedAsyncioTestCase):
    async def test_unsupported_filters_never_fall_back(self):
        for field, value in (("time_range", "day"), ("include_domains", ["example.com"])):
            for provider in ("tavily", "agent_search", "unknown"):
                assert public_search_capabilities(provider)[f"supports_{field}"] is (provider == "tavily")
            with pytest.raises(WebResearchError) as error:
                validate_search_options(WebSearchOptions(enabled=True, **{field: value}), "agent_search")
            assert error.value.code == f"web_search_{field}_unsupported"
            with patch.object(AgentSearchClient, "_request", side_effect=AssertionError("不应发请求")):
                with pytest.raises(WebResearchError) as direct:
                    await AgentSearchClient("http://127.0.0.1:3939").search(SearchRequest(query="资料", **{field: value}))
                assert direct.value.code == error.value.code

    async def test_strict_filters_and_cache(self):
        requests = []

        def respond(request):
            assert request.url.path == "/search"
            requests.append(json.loads(request.content))
            return httpx.Response(200, json={"results": [
                {"url": "https://" + host, "content": "摘要", "raw_content": "正文", "published_date": date}
                for host, date in [("badexample.com", "2026-03-09"), ("example.com.other.org", "2026-03-09"),
                                   ("example.com/old", "2026-03-05"), ("example.com/unknown", ""),
                                   ("example.com/future", "2026-04-01"), ("docs.example.com", "Mon, 09 Mar 2026 19:00:00 GMT"),
                                   ("example.com", "2026-03-10T01:00:00Z")]
            ]})

        clear_web_search_cache()
        self.addCleanup(clear_web_search_cache)
        client = TavilySearchClient("test", transport=httpx.MockTransport(respond))
        tool = SearchPublicWebTool(Settings(_env_file=None), client)

        async def run(period, site):
            options = WebSearchOptions(enabled=True, time_range=period, include_domains=[site], source_preference="technical")
            return await tool.execute({"query": "限定搜索", "include_domains": ["other.org"], "time_range": "year"},
                                      ToolContext(platform_name="manual", web_search_options=options))

        with patch("app.research.tavily.datetime", wraps=datetime, create=True) as clock, patch(
            "app.research.tavily.filter_public_source_urls", side_effect=lambda urls: set(urls),
        ):
            clock.now.return_value = datetime(2026, 3, 10, 12, tzinfo=timezone.utc)
            day = await run("day", "example.com")
            assert [s["url"] for s in day.data["sources"]] == ["https://docs.example.com", "https://example.com"]
            assert (await run("week", "example.com")).data["source_count"] == 3
            empty = await run("week", "missing.org")
            assert not empty.ok and "筛选" in empty.message
        assert [r["time_range"] for r in requests] == ["day", "week", "week"]
        assert requests[0]["include_domains"] == ["example.com"]
        assert requests[0]["include_domains_mode"] == "restrict"
        assert requests[0]["filter_by_published_date"] and requests[0]["include_published_date"]

    async def test_required_search_bypasses_cache_and_sites_are_isolated(self):
        sent = []

        def respond(request):
            site, = json.loads(request.content)["include_domains"]
            sent.append(site)
            return httpx.Response(200, json={"results": [{"url": f"https://{site}", "raw_content": "原文"}]})

        clear_web_search_cache()
        self.addCleanup(clear_web_search_cache)
        tool = SearchPublicWebTool(Settings(_env_file=None), TavilySearchClient("test", transport=httpx.MockTransport(respond)))
        with patch("app.research.tavily.filter_public_source_urls", side_effect=lambda urls: set(urls)):
            for site, mode in [("a.org", "auto"), ("a.org", "auto"), ("b.org", "auto"), ("b.org", "required")]:
                options = WebSearchOptions(enabled=True, strategy=mode, include_domains=[site])
                result = await tool.execute({"query": "相同问题"}, ToolContext(platform_name="manual", web_search_options=options))
                assert result.data["sources"][0]["domain"] == site
                assert result.data["search_metadata"]["strategy"] == mode
        assert sent == ["a.org", "b.org", "b.org"]

    async def test_excerpt_only_from_read_page(self):
        def respond(request):
            if request.url.path == "/extract":
                return httpx.Response(200, json={"results": [{"url": "https://example.com/b", "raw_content": "提取正文"}]})
            return httpx.Response(200, json={"results": [
                {"url": "https://example.com/" + key, "content": "只有摘要", "raw_content": body}
                for key, body in [("a", "原网页正文"), ("b", None), ("c", None)]
            ]})

        client = TavilySearchClient("test", transport=httpx.MockTransport(respond))
        self.addCleanup(clear_web_search_cache)
        with patch("app.research.tavily.filter_public_source_urls", side_effect=lambda urls: set(urls)):
            result = await SearchPublicWebTool(Settings(_env_file=None), client).execute(
                {"query": "提取原文"}, ToolContext(platform_name="manual"),
            )
        a, b, c = result.data["sources"]
        assert a["evidence_excerpt"] == "原网页正文"
        assert b["evidence_excerpt"] == "提取正文"
        assert "evidence_excerpt" not in c and c["snippet"] == "只有摘要"
