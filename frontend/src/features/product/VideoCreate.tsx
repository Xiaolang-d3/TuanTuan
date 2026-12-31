import type { ClipboardEventHandler, DragEventHandler, ReactNode } from "react";
import { ArrowUpRight, History, Plus } from "lucide-react";
import ice from "./video-inspiration/ice.jpg";
import city from "./video-inspiration/city.jpg";
import road from "./video-inspiration/road.jpg";
import cloud from "./video-inspiration/cloud.jpg";

/** 灵感卡仅填入描述，不作为参考图提交。 */
export const inspirations = [
  { image: ice, title: "冰原来客", type: "远景", prompt: "橙色外套的旅行者站在冰川前，风吹起围巾，远方飞鸟掠过雪山。镜头沿黑色岩岸缓缓推进。" },
  { image: city, title: "暮色霓虹", type: "都市", prompt: "夕阳落在城市楼宇之间，霓虹灯逐一亮起，镜头沿电车轨道横移，电线从前景掠过。" },
  { image: road, title: "山野公路", type: "航拍", prompt: "一辆红色小车驶过蜿蜒的山间公路，午后阳光穿过松林，航拍镜头从后方低空跟随。" },
  { image: cloud, title: "云海漂流", type: "幻想", prompt: "金色暮光洒满海面，热气球从粉色云层中升起。镜头缓慢拉远，露出水面倒影。" },
];

/** 创作页的导航和示例。nav 放「创作 / 审片」切换，工作区负责草稿、任务和素材事件。 */
export function VideoCreate(props: {
  children: ReactNode;
  nav: ReactNode;
  onHistory: () => void;
  onNew: () => void;
  onExample: (prompt: string) => void;
  onPaste: ClipboardEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
}) {
  return (
    <section className="video15" data-look="1" data-layout="2" aria-label="视频创作工作台">
      <header id="head">
        <strong className="video-title">视频创作</strong>
        {props.nav}
        <div className="row">
          <button className="bare" onClick={props.onHistory}><History />生成记录</button>
          <button onClick={props.onNew}><Plus />新建视频</button>
        </div>
      </header>
      <main onDragOver={event => event.preventDefault()} onDrop={props.onDrop} onPaste={props.onPaste}>
        <div className="intro"><h1>你想创作怎样的视频？</h1><p>写下画面描述，或用一张图片开启创作</p></div>
        {props.children}
        <section className="inspire">
          <div className="spread"><h2>镜头灵感</h2><small>选择示例填入画面描述</small></div>
          <div className="cards">
            {inspirations.map(item => (
              <button key={item.title} className="tile" aria-label={`${item.title}，使用同款`} onClick={() => props.onExample(item.prompt)}>
                <img alt="" src={item.image} /><em>{item.type}</em><span>{item.title}<ArrowUpRight /></span>
              </button>
            ))}
          </div>
        </section>
        <div className="footer"><span className="shortcut"><kbd>Ctrl</kbd> + <kbd>Enter</kbd> 生成视频</span></div>
      </main>
    </section>
  );
}
