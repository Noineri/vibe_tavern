import type { CSSProperties, ReactNode } from "react";
import { AnimatePresence, motion, type Transition } from "framer-motion";

export interface AnimatedDisclosureProps {
  /** Whether the disclosure body is expanded. */
  open: boolean;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  /** Explicit clamped height for resizable disclosures; omitted = natural height. */
  expandedHeight?: number;
  /** Optional timing override, including duration 0 for direct manipulation. */
  transition?: Transition;
  /**
   * Retain the body in the DOM while collapsed so local control state survives.
   * Collapsed retained content is inert and hidden from the accessibility tree.
   */
  keepMounted?: boolean;
  /** Optional test hook applied to the animated wrapper. */
  "data-testid"?: string;
}

const OPEN = { height: "auto", opacity: 1 } as const;
const CLOSED = { height: 0, opacity: 0 } as const;
const TRANSITION = { duration: 0.25, ease: "easeOut" } as const;

/**
 * Shared accordion-body transition: height 0 ↔ auto plus opacity, matching the
 * original LorebookAccordion motion exactly.
 * Resizable consumers can supply a clamped numeric height and their transition;
 * presence still owns mounting and waits for the closing animation to finish.
 */
export function AnimatedDisclosure({
  open,
  children,
  className,
  style,
  expandedHeight,
  transition = TRANSITION,
  keepMounted = false,
  "data-testid": testId,
}: AnimatedDisclosureProps) {
  const mergedStyle: CSSProperties = { ...style, overflow: "hidden" };
  const expanded = expandedHeight === undefined ? OPEN : { ...OPEN, height: expandedHeight };

  if (keepMounted) {
    return (
      <motion.div
        className={className}
        style={mergedStyle}
        initial={false}
        animate={open ? expanded : CLOSED}
        transition={transition}
        inert={open ? undefined : true}
        aria-hidden={open ? undefined : true}
        data-testid={testId}
      >
        {children}
      </motion.div>
    );
  }

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          className={className}
          style={mergedStyle}
          initial={CLOSED}
          animate={expanded}
          exit={CLOSED}
          transition={transition}
          data-testid={testId}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
