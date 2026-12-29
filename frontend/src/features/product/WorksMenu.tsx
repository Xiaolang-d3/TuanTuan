import { useContext, useEffect, useRef, useState } from "react";
import { Check, Info, List, Moon, RefreshCw, RotateCcw, SlidersHorizontal, SquareCheck, Star, Sun, Trash2, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { ThemeContext } from "../appearance/ThemeProvider";
import type { WorkSort } from "./worksApi";
import "./WorksMenu.css";

/** 作品筛选条件。period 为时间选项下标，自定义日期采用本地年月日。 */
export type WorksFilters = { sort: WorkSort; starredOnly: boolean; period: number; from: string; to: string };

/** 返回未限制范围的作品筛选条件，并为自定义日期预填最近一个月。 */
export function defaultWorksFilters(): WorksFilters {
  const date = new Date();
  const to = date.toLocaleDateString("sv-SE");
  date.setDate(date.getDate() - 30);
  return { sort: "newest", starredOnly: false, period: 0, from: date.toLocaleDateString("sv-SE"), to };
}

type MenuProps = {
  initial: "menu" | "filters";
  onClose: () => void;
  filters: WorksFilters;
  onApply: (value: WorksFilters) => void;
  view: string;
  onView: (value: string) => void;
  allowMasonry: boolean;
  trashMode: boolean;
  trashCount: number;
  onTrash: () => void;
  onRefresh: () => void;
  onSelect: () => void;
  count: (value: WorksFilters) => Promise<number>;
};

const titles = { menu: "我的作品", filters: "筛选与排序", layout: "显示方式", guide: "操作指南" };
const layouts = { comfortable: "舒适列表", compact: "紧凑列表", dual: "双列网格", triple: "三列网格", pure: "纯图浏览", masonry: "瀑布流" };
const sorts = [["newest", "最新优先"], ["oldest", "最早优先"], ["name", "按名称排序"], ["size", "文件从大到小"]] as const;

/** 打开作品管理或筛选面板，仅在应用时把筛选草稿交给父页面。 */
export function WorksMenu(props: MenuProps) {
  const [panel, setPanel] = useState<keyof typeof titles>(props.initial);
  const [draft, setDraft] = useState(props.filters);
  const [total, setTotal] = useState<number>();
  const close = useRef<HTMLButtonElement>(null);
  const theme = useContext(ThemeContext);
  const dark = theme?.resolved === "dark";
  const today = new Date().toLocaleDateString("sv-SE");
  const invalid = draft.period === 4 && (!draft.from || !draft.to || draft.from > draft.to || draft.to > today);
  const { onClose, count, trashMode } = props;

  useEffect(() => { close.current?.focus(); }, [panel]);
  useEffect(() => {
    if (panel !== "filters" || invalid) return;
    // 切换条件时忽略旧请求，统计失败仍允许直接应用筛选。
    let active = true;
    setTotal(undefined);
    count(draft).then(value => { if (active) setTotal(value); }, () => {});
    return () => { active = false; };
  }, [panel, draft, invalid, count]);

  function finish(action: () => void) {
    action();
    onClose();
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent backdropClassName="works-menu-mask" className="works-menu-sheet" initialFocus={close}>
        <div className="works-menu-heading">
          <DialogTitle>{titles[panel]}</DialogTitle>
          <DialogClose ref={close} aria-label="关闭"><X /></DialogClose>
        </div>
        {panel === "menu" && <div className="works-menu-actions">
          <button onClick={() => finish(() => props.onApply({ ...draft, starredOnly: !draft.starredOnly }))}>
            <Star />{draft.starredOnly ? "显示全部作品" : "只看收藏"}
          </button>
          <button onClick={() => setPanel("filters")}><SlidersHorizontal />筛选与排序</button>
          {!trashMode && <button onClick={() => finish(props.onSelect)}><SquareCheck />批量选择</button>}
          {!trashMode && <button className="works-menu-layout" onClick={() => setPanel("layout")}><List />显示方式</button>}
          {theme && <button onClick={() => finish(() => theme.setPreference(dark ? "light" : "dark"))}>
            {dark ? <Sun /> : <Moon />}{dark ? "切换浅色外观" : "切换深色外观"}
          </button>}
          <button onClick={() => finish(() => props.onApply(defaultWorksFilters()))}><RotateCcw />重置筛选</button>
          <button onClick={() => setPanel("guide")}><Info />手势与快捷键</button>
          <button onClick={() => finish(props.onRefresh)}><RefreshCw />刷新作品</button>
          <button aria-pressed={trashMode} onClick={() => finish(props.onTrash)}><Trash2 />回收站
            {props.trashCount > 0 && <span aria-hidden="true">{props.trashCount}</span>}
          </button>
        </div>}
        {panel === "layout" && Object.entries(layouts).map(([value, label]) =>
          (value !== "masonry" || props.allowMasonry) && <button key={value} aria-pressed={props.view === value}
            onClick={() => finish(() => props.onView(value))}>{label}{props.view === value && <Check />}</button>)}
        {panel === "filters" && <div className="works-menu-filters">
          <span>作品范围</span>
          <div>{["全部作品", "只看收藏"].map((label, i) => <button key={label} aria-pressed={draft.starredOnly === Boolean(i)}
            onClick={() => setDraft({ ...draft, starredOnly: Boolean(i) })}>{label}</button>)}</div>
          <span>创建时间</span>
          <div>{["不限时间", "今天", "近 7 天", "本月", "自定义"].map((label, period) => <button key={label}
            aria-pressed={draft.period === period} onClick={() => setDraft({ ...draft, period })}>{label}</button>)}</div>
          {draft.period === 4 && <div className="works-menu-dates">
            <input aria-label="开始日期" type="date" value={draft.from} max={today} onChange={e => setDraft({ ...draft, from: e.target.value })} />
            <input aria-label="结束日期" type="date" value={draft.to} max={today} onChange={e => setDraft({ ...draft, to: e.target.value })} />
          </div>}
          <span>排序方式</span>
          <div>{sorts.map(([sort, label]) => <button key={sort} aria-pressed={draft.sort === sort}
            onClick={() => setDraft({ ...draft, sort })}>{label}</button>)}</div>
          <footer>
            <button onClick={() => setDraft(defaultWorksFilters())}>重置</button>
            <button disabled={invalid} onClick={() => finish(() => props.onApply(draft))}>
              {invalid ? "请选择有效日期" : total === undefined ? "查看作品" : `查看 ${total} 件作品`}
            </button>
          </footer>
        </div>}
        {panel === "guide" && <div className="works-menu-guide">
          <strong>浏览与管理</strong>左滑作品显示快捷操作。长按后拖动可连续选择，点击日期可选中整组。
          <strong>查看与编辑</strong>左右滑动切换作品，下滑返回。打开创作详情，查看历史版本或继续创作。
          <aside><strong>键盘操作</strong>
            {[["/", "搜索"], ["←　→", "切换作品"], ["Esc", "逐层退出"], ["Shift + 点击", "范围选择"],
              ["Ctrl / ⌘ + 点击", "间隔选择"], ["Ctrl / ⌘ + A", "多选时全选"]].map(([key, label]) =>
              <div key={key}><kbd>{key}</kbd>{label}</div>)}
          </aside>
        </div>}
      </DialogContent>
    </Dialog>
  );
}
