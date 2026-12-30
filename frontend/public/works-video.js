// 仅处理作品播放器的临时地址。实际文件请求由所属标签页发起，Worker 不保存凭据或媒体。
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.destination !== "video" || request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !/^\/works-video\/[a-f0-9-]{36}$/.test(url.pathname)) return;
  event.respondWith(readVideo(event.clientId, url.pathname, request.headers.get("Range")));
});

async function readVideo(clientId, path, range) {
  const client = await self.clients.get(clientId);
  if (!client) return Response.error();
  const { port1, port2 } = new MessageChannel();
  const reply = new Promise(resolve => {
    // 标签页在首包返回前关闭时，释放消息通道。
    const timeout = setTimeout(() => resolve(null), 15000);
    port1.onmessage = event => {
      clearTimeout(timeout);
      resolve(event.data);
    };
  });
  client.postMessage({ type: "works-range", path, range }, [port2]);
  const data = await reply;
  port1.close();
  return data ? new Response(data.body, { status: data.status, headers: data.headers }) : Response.error();
}
