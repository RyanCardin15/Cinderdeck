import styles from "./excelStudio.module.css";

export function Sparkline({
  values,
  width = 68,
  height = 20,
  tone = "default",
  label,
}: {
  readonly values: ReadonlyArray<number>;
  readonly width?: number;
  readonly height?: number;
  readonly tone?: "default" | "success" | "warning" | "danger" | undefined;
  readonly label?: string | undefined;
}) {
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;

  const coords = values.map((val, index) => {
    const x = pad + (index / (values.length - 1)) * innerW;
    const y = pad + innerH - ((val - min) / span) * innerH;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))] as const;
  });

  const linePoints = coords.map(([x, y]) => `${x},${y}`).join(" ");
  const areaPoints = `${pad},${height - pad} ${linePoints} ${width - pad},${height - pad}`;
  const last = coords.at(-1)!;

  const strokeColor =
    tone === "success"
      ? "var(--success)"
      : tone === "warning"
        ? "var(--warning)"
        : tone === "danger"
          ? "var(--destructive)"
          : "var(--primary)";

  return (
    <svg
      className={styles.sparkline}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <polygon points={areaPoints} fill={strokeColor} opacity={0.14} />
      <polyline
        points={linePoints}
        fill="none"
        stroke={strokeColor}
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle cx={last[0]} cy={last[1]} r={2} fill={strokeColor} />
    </svg>
  );
}
