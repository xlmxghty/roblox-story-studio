import type { AppSettings } from "../platform/types";
import { useState, type FormEvent } from "react";
import { useApp } from "./context";
import { Segmented } from "./Segmented";

const metrics = {
  film: ["impressions", "ctr", "first30", "seconds", "watchHours"],
  short: ["engaged", "stayed", "seconds", "subscribers"],
} as const;
type Format = keyof typeof metrics;
type Metric = (typeof metrics)[Format][number];
type Sample = { title: string } & Partial<Record<Metric, number>>;

function valid(key: Metric, n: number) {
  if (!Number.isFinite(n) || n < 0) return false;
  if (key === "ctr" || key === "first30" || key === "stayed") return n <= 100;
  return key === "seconds" || key === "watchHours" || Number.isSafeInteger(n);
}

function read(store: AppSettings, storageKey: string, format: Format): Sample[] | null {
  try {
    const rows = JSON.parse(store.get(storageKey) ?? "[]");
    const fields: readonly string[] = metrics[format];
    if (Array.isArray(rows) && rows.every(row =>
      typeof row.title === "string" && row.title.trim() &&
      Object.keys(row).every(k => k === "title" || (fields.includes(k) && valid(k as Metric, row[k])))
    )) return rows;
  } catch { /* Keep inaccessible or damaged data intact. */ }
  return null;
}

export function Pilots() {
  const { t } = useApp();
  const [format, setFormat] = useState<Format>("film");
  const [age, setAge] = useState<"24h" | "7d">("24h");
  const storageKey = "pilots.v1." + format + "." + age;
  return <section className="pilots">
    <h1>{t("pilotHeading")}</h1>
    <p>{t("pilotHint")}</p>
    <div className="row wrap">
      <Segmented<Format> label={t("pilotFormat")} value={format} onChange={setFormat}
        options={[{ value: "film", label: t("pilotFilms") }, { value: "short", label: "Shorts" }]} />
      <Segmented<"24h" | "7d"> label={t("pilotAge")} value={age} onChange={setAge}
        options={[{ value: "24h", label: t("pilotDay") }, { value: "7d", label: t("pilotWeek") }]} />
    </div>
    <Comparison key={storageKey} storageKey={storageKey} format={format} />
  </section>;
}

function Comparison({ storageKey, format }: { storageKey: string; format: Format }) {
  const { t, uiLang, platform: { settings: store } } = useApp();
  const [rows, setRows] = useState(() => read(store, storageKey, format));
  const [edit, setEdit] = useState<number | null>(null);
  const [error, setError] = useState("");
  if (!rows) return <p role="alert">{t("pilotStorage")}</p>;
  const fields = metrics[format];
  const current = edit === null ? undefined : rows[edit];

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rows) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const title = String(data.get("title")).trim();
    if (!title) return setError(t("pilotTitle"));
    if (rows.some((r, i) => i !== edit && r.title.toLowerCase() === title.toLowerCase()))
      return setError(t("pilotDuplicate"));
    const sample: Sample = { title };
    for (const key of fields) {
      const text = String(data.get(key)).trim().replace(",", ".");
      if (!text) continue;
      if (!/^\d+(\.\d+)?$/.test(text) || !valid(key, Number(text)))
        return setError(t(key) + " — " + t("pilotInvalid"));
      sample[key] = Number(text);
    }
    if (Object.keys(sample).length === 1) return setError(t("pilotMissing"));
    const next = rows.slice();
    next[edit ?? rows.length] = sample;
    try {
      if (JSON.stringify(read(store, storageKey, format)) !== JSON.stringify(rows)) throw new Error();
      const serialized = JSON.stringify(next);
      store.set(storageKey, serialized);
      // The platform can silently reject writes when storage is full.
      if (store.get(storageKey) !== serialized) throw new Error();
    } catch {
      return setError(t("pilotStorage"));
    }
    setRows(next);
    setEdit(null);
    setError("");
  }

  return <>
    <form key={edit ?? "new-" + rows.length} className="card card-body" onSubmit={save}>
      <label>{t("pilotTitle")}<input name="title" required maxLength={150} defaultValue={current?.title} /></label>
      <div className="pilot-fields">
        {fields.map(k => <label key={k}>{t(k)}
          <input inputMode="decimal" name={k} placeholder="—" defaultValue={current?.[k]} />
        </label>)}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="row">
        <button className="btn primary">{t("pilotSave")}</button>
        {current && <button className="btn" type="button" onClick={() => {
          setEdit(null);
          setError("");
        }}>{t("pilotCancel")}</button>}
      </div>
    </form>
    {!rows.length ? <p>{t("pilotEmpty")}</p> : <div style={{ overflowX: "auto" }}>
      <table>
        <thead><tr><th>{t("pilotTitle")}</th>{fields.map(k => <th key={k}>{t(k)}</th>)}<th /></tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>
          <th scope="row">{row.title}</th>
          {fields.map(k => <td key={k}>{row[k]?.toLocaleString(uiLang, { maximumSignificantDigits: 17 }) ?? "—"}</td>)}
          <td><button className="btn" onClick={() => {
            setEdit(i);
            setError("");
          }}>{t("pilotEdit")}</button></td>
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}
