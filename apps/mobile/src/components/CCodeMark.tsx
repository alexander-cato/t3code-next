import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function CCodeMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="CCode"
      height={props.height}
      width={(props.height * 95) / 57}
      viewBox="0 0 95 57"
    >
      <ThemedPath
        d="M40.618 10.174A23 28.5 0 1 0 40.618 46.826L31.426 39.11A11 16.5 0 1 1 31.426 17.89ZM89.618 10.174A23 28.5 0 1 0 89.618 46.826L80.426 39.11A11 16.5 0 1 1 80.426 17.89Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
