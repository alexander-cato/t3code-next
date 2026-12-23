import { useCallback, useRef } from "react";
import {
  TextInput,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from "react-native";

/**
 * Scroll view props that keep the focused field where it is when rows above it change height.
 * `maintainVisibleContentPosition` only follows direct children, and these rows sit in sections.
 */
export function useFocusedFieldAnchor() {
  const scrollRef = useRef<ScrollViewInstance>(null);
  const offset = useRef(0);
  const anchor = useRef<{ readonly field: object; readonly top: number } | null>(null);
  // The sheets remount their scroll view when filters or tabs change, and the new one starts at the top.
  // Memoized because a new ref function would detach and reset on every render.
  const attach = useCallback((view: ScrollViewInstance | null) => {
    scrollRef.current = view;
    offset.current = 0;
    anchor.current = null;
  }, []);
  const measureField = (onMeasured: (field: object, top: number) => void) => {
    const field = TextInput.State.currentlyFocusedInput();
    const content = scrollRef.current?.getInnerViewRef();
    if (field && content) field.measureLayout(content, (_left, top) => onMeasured(field, top));
  };
  return {
    ref: attach,
    scrollEventThrottle: 16,
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      offset.current = event.nativeEvent.contentOffset.y;
    },
    onFocus: () =>
      measureField((field, top) => {
        anchor.current = { field, top };
      }),
    onBlur: () => {
      anchor.current = null;
    },
    onContentSizeChange: () =>
      measureField((field, top) => {
        const previous = anchor.current;
        if (previous?.field !== field) return;
        anchor.current = { field, top };
        if (top !== previous.top)
          scrollRef.current?.scrollTo({
            y: offset.current + top - previous.top,
            animated: false,
          });
      }),
  };
}
