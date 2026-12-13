import { createContext } from "react";
import type { FetchCreationJson } from "./creationRecordsApi";
import type { SearchHit } from "./GlobalSearch";

/** 可由全局面板或当前对话提供的即时操作。 */
export type Command = { label: string; run: () => void };

/** 工作区提供真实导航和检索入口，对话按需补充局部命令。 */
export const CommandContext = createContext<{
  fetchJson: FetchCreationJson;
  commands: Command[];
  recent: Command[];
  onOpen: (hit: SearchHit) => void;
  onFile: (id: number) => void;
  onSkill: (id: string) => void;
} | null>(null);
