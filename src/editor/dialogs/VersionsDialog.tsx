import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { PageThumb } from "@/components/PageThumb";
import { canWrite, deleteShared, listShared, newShareId, openShared, renameShared, shareNow, sharedPlace, type SharedPlace, type SharedVersion } from "@/cloud/versions";
import { deleteVersion, getVersion, listVersions, nameVersion, saveVersion, TooManyNamed, updateVersion, versionName, type VersionRecord } from "@/core/library";
import { useEditor } from "@/core/store";
import type { Design } from "@/core/types";
import { compareDesigns, nothingChanged, type Box, type Comparison, type PageComparison } from "@/core/versionCompare";
import { describeSize } from "@/data/designTypes";
import { date, locale, m, num } from "@/i18n";
import {
  Button,
  IconCloud,
  IconHistory,
  IconLaptop,
  IconPen,
  IconSplit,
  IconTag,
  IconTrash,
  IconUsers,
  Modal,
  Segmented,
  Select,
  Skeleton,
  TextField,
  cx,
  confirm,
  toast,
} from "@/ui";
import "./versionsDialog.css";

type LocalRow = Omit<VersionRecord, "design">;

/** One line of the list: a version kept on this device, or a named one that only the server has (made on another device, or by somebody else). */
interface Row {
  key: string;
  at: number;
  name?: string;
  label?: string;
  local?: LocalRow;
  shared?: SharedVersion;
}

type Where = "device" | "waiting" | "account" | "team";

const NOW = "now";
const full = (at: number) => date(at, { dateStyle: "medium", timeStyle: "short" });
const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
const t = () => m.editorChrome.versions;

/** "5 minutes ago", "yesterday" */
function ago(at: number): string {
  const seconds = Math.round((at - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return t().justNow;
  if (abs < 3600) return relative.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return relative.format(Math.round(seconds / 3600), "hour");
  return relative.format(Math.round(seconds / 86400), "day");
}

/** This device's versions and the server's named ones, newest first; a version of both is one line, with the server's name. */
function mergeRows(local: LocalRow[], shared: SharedVersion[]): Row[] {
  const byShare = new Map(shared.map((v) => [v.id, v]));
  const rows: Row[] = local.map((v) => {
    const there = v.share?.sent ? byShare.get(v.share.id) : undefined;
    if (there) byShare.delete(there.id);
    return { key: `l:${v.id}`, at: v.createdAt, name: there?.name ?? v.name, label: v.label, local: v, shared: there };
  });
  for (const v of byShare.values()) rows.push({ key: `s:${v.id}`, at: v.at, name: v.name, shared: v });
  return rows.sort((a, b) => b.at - a.at);
}

/** The id on the server of a version it has: listed by it, or sent from here (when the list could not be read). */
const sharedIdOf = (row: Row) => row.shared?.id ?? (row.local?.share?.sent ? row.local.share.id : undefined);

function whereOf(row: Row, place: SharedPlace | null): Where {
  if (sharedIdOf(row) && place) return place.space !== place.me ? "team" : "account";
  if (row.local?.share && !row.local.share.sent && place) return "waiting";
  return "device";
}

function rowMeta(row: Row, place: SharedPlace | null): string {
  if (row.shared && place && row.shared.by !== place.me) return t().by(row.shared.byName, ago(row.at));
  if (row.name) return t().by(t().byYou, ago(row.at));
  return row.label ? t().meta(t().label(row.label), ago(row.at)) : t().autosave(ago(row.at));
}

/** Who the person is told a version is with: the team, their account, this device. */
function WhereIcon({ where }: { where: Where }) {
  const text = where === "team" ? t().sharedTeam : where === "account" ? t().sharedAccount : where === "waiting" ? t().waiting : t().deviceOnly;
  const Icon = where === "team" ? IconUsers : where === "account" ? IconCloud : IconLaptop;
  return (
    <span className={cx("cf-versions__where", `is-${where}`)} title={text}>
      <Icon aria-hidden="true" />
      <span className="cf-sr-only">{text}</span>
    </span>
  );
}

/** A page with the boxes of what changed on it outlined. */
function MarkedPage({
  design,
  page,
  marks,
  width,
  label,
}: {
  design: Pick<Design, "width" | "height">;
  page: Design["pages"][number];
  marks: { box: Box; kind: string }[];
  width: number;
  label: string;
}) {
  const pct = (v: number, of: number) => `${(v / of) * 100}%`;
  return (
    <figure className="cf-versions__marked" style={{ width }} aria-label={label}>
      <PageThumb design={design} page={page} width={width} className="cf-versions__thumb" />
      {marks.map((mark, i) => (
        <span
          key={i}
          className={cx("cf-versions__mark", `is-${mark.kind}`)}
          aria-hidden="true"
          style={{
            left: pct(mark.box.x, design.width),
            top: pct(mark.box.y, design.height),
            width: pct(mark.box.width, design.width),
            height: pct(mark.box.height, design.height),
          }}
        />
      ))}
    </figure>
  );
}

function pageStatus(page: PageComparison): string {
  if (page.change === "added") return t().pageAdded;
  if (page.change === "removed") return t().pageRemoved;
  if (page.change === "same") return t().pageSame;
  const parts: string[] = [];
  const count = (kind: string) => page.elements.filter((e) => e.change === kind).length;
  if (page.elements.length) parts.push(t().elementCounts(count("added"), count("removed"), count("changed")));
  if (page.pageChanged) parts.push(t().pageItself);
  if (page.moved) parts.push(t().pageMoved);
  return parts.join(" · ");
}

function summary(c: Comparison): string {
  if (nothingChanged(c)) return t().compareSame;
  const parts: string[] = [];
  if (c.counts.pagesChanged) parts.push(t().pagesChanged(c.counts.pagesChanged));
  if (c.counts.pagesAdded) parts.push(t().pagesAdded(c.counts.pagesAdded));
  if (c.counts.pagesRemoved) parts.push(t().pagesRemoved(c.counts.pagesRemoved));
  if (c.resized) parts.push(t().resized);
  return t().compareSummary(parts);
}

const THUMB = 150;

/** Two versions side by side, page by page, with what changed outlined. */
function CompareView({ before, after }: { before: Design; after: Design }) {
  const comparison = useMemo(() => compareDesigns(before, after), [before, after]);
  const width = (d: Pick<Design, "width" | "height">) => Math.min(THUMB, Math.round((THUMB * 1.2 * d.width) / d.height));
  return (
    <div className="cf-versions__compare">
      <p className="cf-versions__summary" role="status">
        {summary(comparison)}
      </p>
      <ul className="cf-versions__legend" aria-hidden="true">
        <li className="is-added">{t().legendAdded}</li>
        <li className="is-removed">{t().legendRemoved}</li>
        <li className="is-changed">{t().legendChanged}</li>
      </ul>
      <ol className="cf-versions__pages">
        {comparison.pages.map((page) => {
          const n = (page.after ? after.pages.indexOf(page.after) : before.pages.indexOf(page.before!)) + 1;
          const beforeMarks = page.elements.filter((e) => e.change !== "added").map((e) => ({ box: e.was ?? e.box, kind: e.change }));
          const afterMarks = page.elements.filter((e) => e.change !== "removed").map((e) => ({ box: e.box, kind: e.change }));
          return (
            <li key={page.id} className={cx("cf-versions__page", `is-${page.change}`)}>
              <div className="cf-versions__page-head">
                <strong>{t().pageLabel(n)}</strong>
                <span>{pageStatus(page)}</span>
              </div>
              <div className="cf-versions__sides">
                {page.before ? (
                  <MarkedPage design={before} page={page.before} marks={page.change === "removed" ? [] : beforeMarks} width={width(before)} label={t().beforeSide(n)} />
                ) : (
                  <span className="cf-versions__blank" style={{ width: width(before) }} aria-hidden="true" />
                )}
                {page.after ? (
                  <MarkedPage design={after} page={page.after} marks={page.change === "added" ? [] : afterMarks} width={width(after)} label={t().afterSide(n)} />
                ) : (
                  <span className="cf-versions__blank" style={{ width: width(after) }} aria-hidden="true" />
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

interface Naming {
  /** NOW for the open design, else the key of the row named or renamed */
  target: string;
  value: string;
}

/** Saved versions of the open design: name one, compare two, restore one. Named versions of a design of an account or a team are shared there. */
export function VersionsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const designId = useEditor((s) => s.design?.id);
  const current = useEditor((s) => s.design);
  const readOnly = useEditor((s) => s.mode === "view");
  const [place, setPlace] = useState<SharedPlace | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [filter, setFilter] = useState<"all" | "named">("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<Design | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [comparing, setComparing] = useState<{ from: string; to: string } | null>(null);
  const [pair, setPair] = useState<{ before: Design; after: Design } | null>(null);
  const [naming, setNaming] = useState<Naming | null>(null);
  const [busy, setBusy] = useState<"name" | "restore" | "delete" | null>(null);
  const designs = useRef(new Map<string, Design>());

  const writable = !readOnly && canWrite(place);

  const refresh = useCallback(async () => {
    if (!designId) return;
    const local: LocalRow[] = await listVersions(designId).catch(() => []);
    let shared: SharedVersion[] = [];
    const where = await sharedPlace(designId).catch(() => null);
    setPlace(where);
    if (where) {
      try {
        shared = await listShared(where, designId);
        setUnreachable(false);
      } catch {
        setUnreachable(true);
      }
    }
    const list = mergeRows(local, shared);
    setRows(list);
    setSelected((cur) => (cur && list.some((r) => r.key === cur) ? cur : (list[0]?.key ?? null)));
  }, [designId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rowOf = useCallback((key: string | null) => rows?.find((r) => r.key === key) ?? null, [rows]);

  /** The design of a version: this device's, or fetched from the server (with its pictures); kept while the dialog is open. */
  const designOf = useCallback(
    async (key: string): Promise<Design | null> => {
      if (key === NOW) return useEditor.getState().design;
      const known = designs.current.get(key);
      if (known) return known;
      const row = rows?.find((r) => r.key === key);
      if (!row) return null;
      let design: Design | null = null;
      if (row.local) design = (await getVersion(row.local.id))?.design ?? null;
      else if (row.shared && place && designId) design = (await openShared(place, designId, row.shared.id)).design;
      if (design) designs.current.set(key, design);
      return design;
    },
    [rows, place, designId],
  );

  useEffect(() => {
    setPreview(null);
    setPreviewFailed(false);
    if (!selected) return;
    let live = true;
    designOf(selected).then(
      (d) => {
        if (!live) return;
        setPreview(d);
        setPreviewFailed(!d);
      },
      () => live && setPreviewFailed(true),
    );
    return () => {
      live = false;
    };
  }, [selected, designOf]);

  useEffect(() => {
    setPair(null);
    if (!comparing) return;
    let live = true;
    Promise.all([designOf(comparing.from), designOf(comparing.to)]).then(
      ([before, after]) => {
        if (!live) return;
        if (before && after) setPair({ before, after });
        else toast.error(t().loadFailed);
      },
      () => live && toast.error(t().loadFailed),
    );
    return () => {
      live = false;
    };
    // (the open design is compared as it is when the comparison starts)
  }, [comparing, designOf]);

  const startNaming = (target: string) => setNaming({ target, value: target === NOW ? "" : (rowOf(target)?.name ?? "") });

  const saveName = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!naming || !designId) return;
    const name = versionName(naming.value);
    if (!name) return;
    const shareId = place && canWrite(place) ? newShareId() : undefined;
    setBusy("name");
    try {
      if (naming.target === NOW) {
        const design = useEditor.getState().design;
        if (!design) return;
        const record = await nameVersion(design, name, shareId);
        setSelected(`l:${record.id}`);
        if (place && record.share) await shareNow(place, record);
        toast.success(t().named(name));
      } else {
        const row = rowOf(naming.target);
        if (!row) return;
        const there = sharedIdOf(row);
        if (there && place) await renameShared(place, designId, there, name);
        if (row.local) {
          const record = await updateVersion(row.local.id, { name, ...(row.local.name ? {} : { shareId }) });
          if (record && !row.local.name && place && record.share && !record.share.sent) {
            const stored = await getVersion(record.id);
            if (stored) await shareNow(place, { ...record, design: stored.design });
          }
        }
        toast.success(row.name ? t().renamed : t().named(name));
      }
      setNaming(null);
      await refresh();
    } catch (error) {
      toast.error(error instanceof TooManyNamed ? t().tooMany : naming.target === NOW || !rowOf(naming.target)?.name ? t().nameFailed : t().renameFailed);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (row: Row) => {
    if (!designId || !row.name) return;
    const where = whereOf(row, place);
    const ok = await confirm({
      title: t().deleteTitle,
      message: t().deleteMessage(row.name, where === "team" ? "team" : where === "account" ? "account" : "device"),
      confirmLabel: t().delete,
      danger: true,
    });
    if (!ok) return;
    setBusy("delete");
    try {
      const there = sharedIdOf(row);
      if (there && place) await deleteShared(place, designId, there);
      if (row.local) await deleteVersion(row.local.id);
      designs.current.delete(row.key);
      toast.success(t().deleted);
      await refresh();
    } catch {
      toast.error(t().deleteFailed);
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    if (!preview || !selected || !writable) return;
    const row = rowOf(selected);
    if (!row) return;
    const ok = await confirm({ title: t().restoreTitle, message: t().restoreMessage(full(row.at)), confirmLabel: t().restore });
    if (!ok) return;
    const state = useEditor.getState();
    setBusy("restore");
    try {
      if (state.design) await saveVersion(state.design, "Before restoring");
      state.actions.replaceDesign(preview);
      toast.success(t().restored);
      onClose();
    } catch {
      toast.error(t().restoreFailed);
    } finally {
      setBusy(null);
    }
  };

  const shown = rows?.filter((r) => filter === "all" || r.name) ?? null;
  const selectedRow = rowOf(selected);
  const hasNamed = !!rows?.some((r) => r.name);

  const options = useMemo(
    () => [
      { value: NOW, label: t().now },
      ...(rows ?? []).map((r) => ({ value: r.key, label: r.name ? `${r.name} (${full(r.at)})` : full(r.at), textValue: r.name ?? full(r.at) })),
    ],
    [rows],
  );

  const nameForm = (target: string) =>
    naming?.target === target ? (
      <form className="cf-versions__name-form" onSubmit={(e) => void saveName(e)}>
        <TextField
          label={t().nameLabel}
          placeholder={t().namePlaceholder}
          value={naming.value}
          maxLength={100}
          autoFocus
          onChange={(e) => setNaming({ ...naming, value: e.target.value })}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            if (e.key !== "Escape") return;
            // closes the form, not the dialog
            e.stopPropagation();
            e.preventDefault();
            setNaming(null);
          }}
        />
        <div className="cf-versions__name-actions">
          <Button type="button" variant="secondary" size="sm" onClick={() => setNaming(null)}>
            {t().nameCancel}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={!versionName(naming.value)} loading={busy === "name"}>
            {t().nameSave}
          </Button>
        </div>
      </form>
    ) : null;

  const previewPane = () => {
    if (!selectedRow) return <p className="cf-versions__hint">{rows && rows.length ? t().selectHint : t().emptyPreview}</p>;
    if (previewFailed) return <p className="cf-versions__hint">{t().loadFailed}</p>;
    if (!preview)
      return (
        <div className="cf-versions__canvas" aria-hidden="true">
          <Skeleton height={180} width={240} />
        </div>
      );
    const size = { width: preview.width, height: preview.height };
    return (
      <>
        <div className="cf-versions__canvas">
          <PageThumb design={size} page={preview.pages[0]} width={Math.min(300, Math.round((220 * size.width) / size.height))} className="cf-versions__thumb" />
        </div>
        {preview.pages.length > 1 && (
          <ol className="cf-versions__strip" aria-label={t().allPages}>
            {preview.pages.slice(1, 13).map((page, i) => (
              <li key={page.id}>
                <PageThumb design={size} page={page} width={Math.min(72, Math.round((54 * size.width) / size.height))} className="cf-versions__thumb" />
                <span className="cf-sr-only">{t().pageLabel(i + 2)}</span>
              </li>
            ))}
          </ol>
        )}
        <dl className="cf-versions__facts">
          {selectedRow.name && (
            <div>
              <dt>{t().nameLabel}</dt>
              <dd>{selectedRow.name}</dd>
            </div>
          )}
          <div>
            <dt>{t().saved}</dt>
            <dd>{full(selectedRow.at)}</dd>
          </div>
          <div>
            <dt>{t().titleFact}</dt>
            <dd>{preview.title}</dd>
          </div>
          <div>
            <dt>{t().size}</dt>
            <dd>{describeSize(preview.width, preview.height, preview.unit)}</dd>
          </div>
          <div>
            <dt>{t().pages}</dt>
            <dd>{num(preview.pages.length)}</dd>
          </div>
        </dl>
        {nameForm(selectedRow.key)}
        {!naming && (
          <div className="cf-versions__actions">
            <Button variant="soft" size="sm" icon={<IconSplit aria-hidden="true" />} onClick={() => setComparing({ from: selectedRow.key, to: NOW })}>
              {t().compareWithNow}
            </Button>
            {writable && (
              <Button
                variant="ghost"
                size="sm"
                icon={selectedRow.name ? <IconPen aria-hidden="true" /> : <IconTag aria-hidden="true" />}
                onClick={() => startNaming(selectedRow.key)}
              >
                {selectedRow.name ? t().rename : t().nameThis}
              </Button>
            )}
            {writable && selectedRow.name && (
              <Button variant="ghost" size="sm" icon={<IconTrash aria-hidden="true" />} loading={busy === "delete"} onClick={() => void remove(selectedRow)}>
                {t().delete}
              </Button>
            )}
          </div>
        )}
      </>
    );
  };

  const comparePane = () =>
    comparing && (
      <>
        <div className="cf-versions__compare-head">
          <Button variant="ghost" size="sm" onClick={() => setComparing(null)}>
            {t().backToPreview}
          </Button>
          <strong>{t().compareTitle}</strong>
        </div>
        <div className="cf-versions__pickers">
          <label>
            <span>{t().compareFrom}</span>
            <Select value={comparing.from} options={options} onChange={(from) => setComparing({ ...comparing, from })} aria-label={t().compareFrom} size="sm" />
          </label>
          <label>
            <span>{t().compareTo}</span>
            <Select value={comparing.to} options={options} onChange={(to) => setComparing({ ...comparing, to })} aria-label={t().compareTo} size="sm" />
          </label>
        </div>
        {pair ? (
          <CompareView before={pair.before} after={pair.after} />
        ) : (
          <div aria-hidden="true">
            <Skeleton height={120} />
          </div>
        )}
      </>
    );

  return (
    <Modal
      open={open}
      onClose={onClose}
      size={comparing ? "xl" : "lg"}
      title={t().title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {m.common.close}
          </Button>
          {!comparing && (
            <Button variant="primary" disabled={!preview || !writable} loading={busy === "restore"} onClick={() => void restore()}>
              {t().restoreThis}
            </Button>
          )}
        </>
      }
    >
      <div className={cx("cf-versions", comparing && "is-comparing")}>
        <div className="cf-versions__list-wrap">
          {naming?.target === NOW ? (
            nameForm(NOW)
          ) : (
            <Button variant="soft" icon={<IconTag aria-hidden="true" />} block disabled={!writable || !current} onClick={() => startNaming(NOW)}>
              {t().nameNew}
            </Button>
          )}
          {place && <p className="cf-versions__note">{t().sharedHint(place.space !== place.me)}</p>}
          {unreachable && (
            <p className="cf-versions__note is-warning" role="status">
              {t().unreachable}
            </p>
          )}
          {hasNamed && (
            <Segmented<"all" | "named">
              value={filter}
              onChange={setFilter}
              size="sm"
              fullWidth
              aria-label={t().filterLabel}
              options={[
                { value: "all", label: t().filterAll },
                { value: "named", label: t().filterNamed },
              ]}
            />
          )}
          {shown === null ? (
            <div className="cf-versions__skeleton" aria-hidden="true">
              <Skeleton height={44} />
              <Skeleton height={44} />
              <Skeleton height={44} />
            </div>
          ) : shown.length === 0 ? (
            <div className="cf-versions__empty">
              <IconHistory aria-hidden="true" />
              <p>{filter === "named" ? t().noNamed : t().empty}</p>
              {filter === "all" && <p className="cf-versions__empty-hint">{t().emptyHint}</p>}
            </div>
          ) : (
            <ul className="cf-versions__list" role="listbox" aria-label={t().list}>
              {shown.map((row) => (
                <li key={row.key} role="presentation">
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected === row.key}
                    className={cx("cf-versions__item", selected === row.key && "is-selected", row.name && "is-named")}
                    onClick={() => {
                      setSelected(row.key);
                      if (comparing) setComparing({ from: row.key, to: comparing.to === row.key ? NOW : comparing.to });
                    }}
                  >
                    <span className="cf-versions__when">
                      {row.name && <IconTag aria-hidden="true" className="cf-versions__tag" />}
                      <span className="cf-versions__name">{row.name ?? full(row.at)}</span>
                      {(row.name || place) && <WhereIcon where={whereOf(row, place)} />}
                    </span>
                    <span className="cf-versions__meta">{row.name ? `${full(row.at)} · ${rowMeta(row, place)}` : rowMeta(row, place)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="cf-versions__preview" aria-live="polite">
          {comparing ? comparePane() : previewPane()}
        </div>
      </div>
    </Modal>
  );
}
