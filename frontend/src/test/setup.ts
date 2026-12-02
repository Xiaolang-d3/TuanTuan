import "@testing-library/jest-dom/vitest";

// jsdom 没有 canvas：返回 null 让绘制型组件跳过，避免每次测试输出 Not implemented 噪声。
if (typeof HTMLCanvasElement !== "undefined") HTMLCanvasElement.prototype.getContext = () => null;
