import { Popover } from "@base-ui/react/popover";
import "./popover.css";

type PopoverContentProps = Popover.Popup.Props
  & Pick<Popover.Positioner.Props, "align" | "side" | "sideOffset" | "collisionBoundary" | "positionMethod">
  & Pick<Popover.Portal.Props, "container">;

/** 将浮层渲染到指定容器，按 positionMethod 选择相对文档或视口定位。 */
export function PopoverContent({
  container,
  align = "start",
  side = "bottom",
  sideOffset = 4,
  collisionBoundary,
  positionMethod,
  ...props
}: PopoverContentProps) {
  return (
    <Popover.Portal container={container}>
      <Popover.Positioner
        className="ui-popover-positioner"
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionBoundary={collisionBoundary}
        positionMethod={positionMethod}
        collisionPadding={8}
      >
        <Popover.Popup {...props} />
      </Popover.Positioner>
    </Popover.Portal>
  );
}

export { Popover };
