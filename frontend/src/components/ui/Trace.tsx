/*
 * Adapted from https://ui.shadcn.com/r/styles/base-nova/trace.json
 * MIT License — Copyright (c) 2023 shadcn
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import type { ComponentProps } from "react";
import "./trace.css";

/** Groups inline execution trace rows. */
export function Trace(props: ComponentProps<"div">) {
  return <div data-slot="trace" {...props} />;
}

/** Renders one trace row with an optional execution state. */
export function TraceLine({ status, ...props }: ComponentProps<"span"> & { status?: "running" | "error" | "pending" }) {
  return <span data-slot="trace-line" data-status={status} {...props} />;
}

/** Wraps a decorative trace icon. */
export function TraceIcon(props: ComponentProps<"span">) {
  return <span data-slot="trace-icon" aria-hidden="true" {...props} />;
}

/** Renders the trace action label. */
export function TraceTitle(props: ComponentProps<"span">) {
  return <span data-slot="trace-title" {...props} />;
}

/** Renders secondary information such as the duration. */
export function TraceDescription(props: ComponentProps<"span">) {
  return <span data-slot="trace-description" {...props} />;
}

/** Controls disclosure of trace details. */
export function TraceCollapsible(props: ComponentProps<typeof Collapsible.Root>) {
  return <Collapsible.Root data-slot="trace-collapsible" {...props} />;
}

/** Provides a keyboard-accessible disclosure trigger with a chevron. */
export function TraceCollapsibleTrigger({ children, ...props }: ComponentProps<typeof Collapsible.Trigger>) {
  return <Collapsible.Trigger data-slot="trace-collapsible-trigger" {...props}>
    {children}
    <TraceIcon><ChevronRight size={16} /></TraceIcon>
  </Collapsible.Trigger>;
}

/** Provides the indented disclosure panel for related trace entries. */
export function TraceCollapsibleContent({ children, ...props }: ComponentProps<typeof Collapsible.Panel>) {
  return <Collapsible.Panel data-slot="trace-collapsible-content" {...props}>
    <div data-slot="trace-collapsible-content-inner">{children}</div>
  </Collapsible.Panel>;
}
