import type { SVGProps } from "react";
import { CCODE_MARK_PATH } from "./ccodeMarkPath";

export function CCodeMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 95 57" xmlns="http://www.w3.org/2000/svg">
      <path d={CCODE_MARK_PATH} fill="currentColor" />
    </svg>
  );
}
