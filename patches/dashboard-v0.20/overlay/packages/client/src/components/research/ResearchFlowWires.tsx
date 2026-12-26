import { useEffect, useId, useState } from "react";
import type { FlowEdge } from "./research-flow-graph.js";
import { flowEdgePath, type FlowGeometry, type FlowLayoutMode } from "./research-flow-layout.js";

export interface PositionedFlowWire extends FlowEdge {
  path: string;
  key: string;
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export function buildFlowWires(geometry: FlowGeometry, edges: FlowEdge[], mode: FlowLayoutMode): PositionedFlowWire[] {
  return edges.map((edge, index) => ({
    ...edge,
    path: flowEdgePath(
      edge,
      geometry.positions.get(edge.from)!,
      geometry.positions.get(edge.to)!,
      index,
      mode,
      (edge.kind === "route" || edge.kind === "supervise") ? geometry.routeGutters.get(edge.to) : undefined,
    ),
    key: JSON.stringify([edge.kind, edge.from, edge.to]),
  }));
}

function wireHighlight(from: string, to: string, focusId?: string): "lit" | "dim" | undefined {
  if (!focusId) return undefined;
  return focusId === from || focusId === to ? "lit" : "dim";
}

/** Small gliding silhouette shared by the canvas and its legend. */
function CarrierPigeonGeometry() {
  return <path d="M-9 3 -4 0 -8 -7 Q-2 -6 2 -2 Q5 -5 7 -2 L10 -1 7 0 Q4 5 -3 3 L-9 6Z" />;
}

export function LegendPigeon() {
  return <svg className="flow-legend-pigeon" fill="currentColor" viewBox="-11 -9 23 17" aria-hidden="true">
    <CarrierPigeonGeometry />
  </svg>;
}

export function ResearchFlowWires({ geometry, wires, focusId, onInspect, onHover, wireLabel }: {
  geometry: FlowGeometry;
  wires: readonly PositionedFlowWire[];
  focusId?: string;
  onInspect?: (edge: FlowEdge) => void;
  onHover?: (id: string | undefined) => void;
  wireLabel: (edge: FlowEdge) => string;
}) {
  const id = useId();
  return <svg className="flow-edges" width={geometry.width} height={geometry.height} aria-hidden={onInspect ? undefined : true}>
    <defs>{["normal", "lit", "route", "supervise"].map(kind => <marker key={kind} id={`${id}-${kind}`} className={`flow-arrow-${kind}`}
      markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M0 0 8 4 0 8 2 4Z" />
    </marker>)}</defs>
    {wires.map(wire => {
      const { key, from, to, kind, active, pigeon, path } = wire;
      const highlight = wireHighlight(from, to, focusId);
      const marker = kind === "route" ? "route"
        : kind === "supervise" ? "supervise"
          : (highlight === "lit" || active) ? "lit" : "normal";
      return <g key={key}>
        <path
          className="flow-wire"
          data-flow-edge={kind}
          data-from={from}
          data-to={to}
          data-active={active ? "true" : undefined}
          data-pigeon={pigeon ? "true" : undefined}
          data-highlight={highlight}
          d={path}
          markerEnd={kind === "peer" ? undefined : `url(#${id}-${marker})`}
        />
        {onInspect && <path className="flow-wire-hit" d={path} fill="none" stroke="transparent" strokeWidth="14"
          style={{ pointerEvents: "stroke" }} role="button" tabIndex={0} aria-label={wireLabel(wire)}
          onPointerDown={event => event.stopPropagation()}
          onMouseEnter={() => onHover?.(from)} onMouseLeave={() => onHover?.(undefined)}
          onFocus={() => onHover?.(from)} onBlur={() => onHover?.(undefined)}
          onClick={() => onInspect(wire)} onKeyDown={event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            onInspect(wire);
          }} />}
      </g>;
    })}
  </svg>;
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(REDUCED_MOTION_QUERY).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

/** Native motion keeps the gliding silhouettes on the same cubic paths as their tracks. */
export function ResearchFlowSky({ geometry, wires, focusId, visible }: {
  geometry: FlowGeometry;
  wires: readonly PositionedFlowWire[];
  focusId?: string;
  visible: boolean;
}) {
  const pigeonWires = wires.filter(wire => wire.pigeon);
  const reducedMotion = useReducedMotion();
  if (!pigeonWires.length || !visible || reducedMotion) return null;

  return <svg className="flow-sky" data-testid="research-flow-sky" width={geometry.width} height={geometry.height} aria-hidden="true">
    {pigeonWires.map((wire, index) => <g
      key={wire.key}
      className="flow-pigeon"
      data-flow-pigeon={wire.kind}
      data-from={wire.from}
      data-to={wire.to}
      data-highlight={wireHighlight(wire.from, wire.to, focusId)}
      fill={index % 2 ? "var(--accent-green)" : "var(--accent-primary)"}
    >
      <g className="flow-pigeon-flight">
        <animateMotion path={wire.path} rotate="auto" dur={`${7 + index % 4 * 2}s`}
          begin={`${-(7 + index % 4 * 2) * (0.3 + index % 5 * 0.1)}s`} repeatCount="indefinite" />
        <CarrierPigeonGeometry />
      </g>
    </g>)}
  </svg>;
}
