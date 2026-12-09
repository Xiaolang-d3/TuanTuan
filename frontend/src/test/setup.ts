import "@testing-library/jest-dom/vitest";

// jsdom 没有 canvas：返回 null 让绘制型组件跳过，避免每次测试输出 Not implemented 噪声。
if (typeof HTMLCanvasElement !== "undefined") HTMLCanvasElement.prototype.getContext = () => null;

// Node >=25 默认开启 --experimental-webstorage，未传 --localstorage-file 时会遮蔽 jsdom 的 Storage。
if (typeof window !== "undefined" && (!(window.localStorage instanceof Storage) || !(window.sessionStorage instanceof Storage))) {
  const jsdomWin = window as Window & { _localStorage?: unknown; _sessionStorage?: unknown };
  const install = (name: "localStorage" | "sessionStorage", value: Storage): void => {
    const desc = { configurable: true, writable: true, value };
    Object.defineProperty(window, name, desc);
    Object.defineProperty(globalThis, name, desc);
  };

  if (jsdomWin._localStorage instanceof Storage && !(window.localStorage instanceof Storage)) {
    install("localStorage", jsdomWin._localStorage);
  }
  if (jsdomWin._sessionStorage instanceof Storage && !(window.sessionStorage instanceof Storage)) {
    install("sessionStorage", jsdomWin._sessionStorage);
  }
}
