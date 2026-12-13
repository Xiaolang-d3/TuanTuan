import { useEffect, useRef, useState } from "react";
import { appRouteHash, initialAppRoute, isPublicEntryHash, parseAppHash, routeForSection, type AppRoute } from "../routing";
import type { ViewKey } from "../types";

/** 读取并同步应用路由，返回页面导航方法和用于判断导航是否过期的计数。 */
export function useAppRoute() {
  const [appRoute, setAppRoute] = useState<AppRoute>(() => initialAppRoute(window.location.hash));
  // 用户操作和浏览器导航共用此计数，供异步加载判断导航是否已被替代。
  const navigationIntent = useRef(0);
  const entry = useRef<number>(window.history.state?.tuantuanIndex ?? 0);
  const direction = useRef<"forward" | "back">("forward");

  function navigateRoute(route: AppRoute, replace = false) {
    navigationIntent.current += 1;
    direction.current = "forward";
    const nextHash = appRouteHash(route);
    const nextRoute = parseAppHash(nextHash) ?? route;
    setAppRoute(nextRoute);
    if (replace) {
      window.history.replaceState(window.history.state, "", nextHash);
    } else if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }

  function setActiveView(view: ViewKey) {
    navigateRoute(routeForSection(view));
  }

  useEffect(() => {
    const canonicalHash = appRouteHash(initialAppRoute(window.location.hash));
    // 在原有哈希历史条目上标记顺序，不额外增加浏览器的返回步数。
    window.history.replaceState({ ...window.history.state, tuantuanIndex: entry.current }, "", canonicalHash);
    function syncRoute() {
      if (isPublicEntryHash(window.location.hash)) return;
      navigationIntent.current += 1;
      const next = initialAppRoute(window.location.hash);
      const canonicalHash = appRouteHash(next);
      const index = window.history.state?.tuantuanIndex ?? entry.current + 1;
      direction.current = index < entry.current ? "back" : "forward";
      entry.current = index;
      window.history.replaceState({ ...window.history.state, tuantuanIndex: index }, "", canonicalHash);
      setAppRoute(next);
    }
    window.addEventListener("hashchange", syncRoute);
    return () => window.removeEventListener("hashchange", syncRoute);
  }, []);

  return { appRoute, navigateRoute, navigationIntent, setActiveView, direction: direction.current };
}
