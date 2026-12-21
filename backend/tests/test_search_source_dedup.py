import unittest
from unittest.mock import patch

import httpx

from app.config import Settings
from app.research.tavily import TavilySearchClient
from app.research.web import AgentSearchClient
from app.tools import SearchPublicWebTool, ToolContext


class SearchSourceDedupTest(unittest.IsolatedAsyncioTestCase):
    async def test_deduplicate_before_reading_and_keep_distinct_skus(self):
        base = "https://93.184.216.34/item"
        urls = [f"{base}?sku={sku}" for sku in ("X", "Y", "Z", "A", "B")]
        results = [
            {"url": f"{base}/?utm_source=a&sku=X#details", "score": 0.95},
            {"url": urls[1]},
            {"url": urls[0], "content": "完整的商品介绍", "score": 0.7},
            {"url": f"{urls[1]}&gclid=123"},
            *({"url": url} for url in urls[2:]),
        ]
        reads = []

        def respond(path, params):
            if path == "/search":
                return {"results": [{"title": "相同标题", "snippet": "详情", **item} for item in results]}
            reads.append(params["url"])
            return {"success": True, "content": "商品参数"}

        client = AgentSearchClient("http://127.0.0.1:3939")
        with patch.object(AgentSearchClient, "_request", side_effect=respond):
            result = await SearchPublicWebTool(Settings(), client).execute(
                {"query": "商品多规格去重"}, ToolContext(platform_name="manual")
            )
        self.assertCountEqual(reads, urls[1:4])
        self.assertEqual([item["url"] for item in result.data["sources"]], urls)
        self.assertEqual(result.data["source_count"], 5)
        self.assertEqual(result.message, "检索完成，找到 5 条公开来源")
        self.assertEqual(result.data["evidence_count"], 5)
        self.assertEqual(result.data["sources"][0]["content"], "完整的商品介绍")

    async def test_tavily_keeps_better_duplicate_before_limit(self):
        item = {"url": "https://93.184.216.34/product", "title": "商品"}
        response = httpx.Response(200, json={"results": [item, {**item, "raw_content": "参数表"}]})
        client = TavilySearchClient("test", transport=httpx.MockTransport(lambda _: response))
        sources = await client.search("商品参数去重", 1)
        self.assertEqual([source["content"] for source in sources], ["参数表"])
