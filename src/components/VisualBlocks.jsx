import { useEffect, useId, useState } from "react";
import { Check, Code2, Copy } from "lucide-react";
import "./VisualBlocks.css";

function tryParseJson(raw) {
  try {
    const cleaned = String(raw || "").trim();
    if (!cleaned.startsWith("{") && !cleaned.startsWith("[")) return null;
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

/**
 * Connected node-and-connector workflow cards (e.g. Load Audio -> VoxCPM2 -> Save Audio)
 */
export function WorkflowBlock({ code, fallback }) {
  const data = tryParseJson(code);
  const steps = Array.isArray(data?.steps) ? data.steps : Array.isArray(data) ? data : null;
  if (!steps || !steps.length) return fallback;

  return (
    <div className="vb-container vb-workflow-wrap">
      {data?.title && <div className="vb-header-title">{data.title}</div>}
      <div className="vb-workflow-track">
        {steps.map((step, idx) => {
          const items = Array.isArray(step.items) ? step.items : [];
          const tone = step.tone || (items.length > 0 ? "teal" : "slate");
          return (
            <div key={idx} className="vb-workflow-node-wrap">
              {idx > 0 && <div className={`vb-connector tone-${tone}`} aria-hidden="true" />}
              <div className={`vb-workflow-card tone-${tone}${items.length ? " has-body" : ""}`}>
                <div className="vb-workflow-card-head">
                  <span className="vb-workflow-card-title">{step.title || `Step ${idx + 1}`}</span>
                  {step.subtitle && <span className="vb-workflow-card-sub">{step.subtitle}</span>}
                </div>
                {items.length > 0 && (
                  <div className="vb-workflow-card-body">
                    {items.map((item, i) => (
                      <div key={i} className="vb-workflow-item">
                        {typeof item === "string" ? item : `${item.label}: ${item.value}`}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Sticky-notes board for key takeaways, study notes, and flashcards
 */
export function StickyNotesBlock({ code, fallback }) {
  const data = tryParseJson(code);
  const notes = Array.isArray(data?.notes) ? data.notes : Array.isArray(data) ? data : null;
  if (!notes || !notes.length) return fallback;

  return (
    <div className="vb-container vb-sticky-wrap">
      {data?.title && <div className="vb-header-title">{data.title}</div>}
      <div className="vb-sticky-grid">
        {notes.map((note, idx) => {
          const color = note.color || ["teal", "amber", "blue", "rose"][idx % 4];
          return (
            <div key={idx} className={`vb-sticky-card color-${color}`}>
              <div className="vb-sticky-pin" aria-hidden="true" />
              {note.title && <div className="vb-sticky-title">{note.title}</div>}
              <div className="vb-sticky-body">{note.body || note.text || ""}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Side-by-side comparison cards
 */
export function CompareBlock({ code, fallback }) {
  const data = tryParseJson(code);
  const columns = Array.isArray(data?.columns) ? data.columns : null;
  if (!columns || !columns.length) return fallback;

  return (
    <div className="vb-container vb-compare-wrap">
      {data?.title && <div className="vb-header-title">{data.title}</div>}
      <div className="vb-compare-grid">
        {columns.map((col, idx) => {
          const palette = ["teal", "blue", "amber", "violet"][idx % 4];
          return (
            <div key={idx} className={`vb-compare-card color-${palette}${col.highlight ? " highlighted" : ""}`}>
              <div className="vb-compare-head">
                <span className="vb-compare-name">{col.name || `Option ${idx + 1}`}</span>
                {col.badge && <span className="vb-compare-badge">{col.badge}</span>}
              </div>
              <ul className="vb-compare-points">
                {(Array.isArray(col.points) ? col.points : []).map((pt, pIdx) => (
                  <li key={pIdx}>{pt}</li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Lazy-loaded Mermaid diagram renderer themed to LinkDok
 */
export function MermaidBlock({ code, fallback }) {
  const uniqueId = useId().replace(/:/g, "");
  const [svg, setSvg] = useState("");
  const [error, setError] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError(false);

    (async () => {
      try {
        const mermaidMod = await import("mermaid");
        const mermaid = mermaidMod.default || mermaidMod;
        const isLight = document.body.classList.contains("light-mode");

        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: isLight ? "default" : "dark",
          themeVariables: isLight
            ? {
                primaryColor: "#dceeea",
                primaryTextColor: "#173b37",
                primaryBorderColor: "#168f7c",
                lineColor: "#168f7c",
                secondaryColor: "#e7f4f1",
                tertiaryColor: "#ffffff",
              }
            : {
                primaryColor: "#173b36",
                primaryTextColor: "#e8f5f2",
                primaryBorderColor: "#57cdb8",
                lineColor: "#57cdb8",
                secondaryColor: "#12302d",
                tertiaryColor: "#0d211f",
              },
        });

        const { svg: renderedSvg } = await mermaid.render(`ld-mermaid-${uniqueId}`, String(code || "").trim());
        if (!cancelled) setSvg(renderedSvg);
      } catch {
        if (!cancelled) setError(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [code, uniqueId]);

  if (error || !svg) {
    return fallback;
  }

  return (
    <div className="vb-container vb-mermaid-wrap">
      <div className="vb-mermaid-toolbar">
        <span className="vb-mermaid-label">Diagram</span>
        <div className="vb-mermaid-actions">
          <button
            type="button"
            className="vb-tool-btn"
            onClick={() => setShowCode((s) => !s)}
            title={showCode ? "View diagram" : "View Mermaid source"}
          >
            <Code2 size={13} />
            <span>{showCode ? "Diagram" : "Code"}</span>
          </button>
          <button
            type="button"
            className="vb-tool-btn"
            onClick={() => {
              navigator.clipboard?.writeText(code);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
            title="Copy Mermaid code"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      </div>
      {showCode ? (
        fallback
      ) : (
        <div
          className="vb-mermaid-svg"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
    </div>
  );
}
