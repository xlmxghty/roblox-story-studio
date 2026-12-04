import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { ProjectRepository } from "../core/repository";
import type { Lang } from "../core/types";
import { describeError, makeTranslator, type Translate } from "../i18n";
import type { Platform } from "../platform/types";

interface ConfirmRequest {
  message: string;
  resolve: (ok: boolean) => void;
}

interface AppCtx {
  platform: Platform;
  repo: ProjectRepository;
  uiLang: Lang;
  setUiLang: (l: Lang) => void;
  t: Translate;
  err: (e: unknown) => string;
  confirm: (message: string) => Promise<boolean>;
}

const Ctx = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("AppProvider missing");
  return v;
}

export function AppProvider(props: { platform: Platform; initialLang: Lang; children: ReactNode; onLangChange?: (l: Lang) => void }) {
  const { platform, initialLang, onLangChange } = props;
  const [uiLang, setLang] = useState<Lang>(initialLang);
  const [pending, setPending] = useState<ConfirmRequest | null>(null);
  const repo = useMemo(() => new ProjectRepository(platform.fs, platform.projectsRoot), [platform]);
  const t = useMemo(() => makeTranslator(uiLang), [uiLang]);

  const setUiLang = useCallback(
    (l: Lang) => {
      setLang(l);
      onLangChange?.(l);
    },
    [onLangChange],
  );

  const confirm = useCallback(
    (message: string) => new Promise<boolean>((resolve) => setPending({ message, resolve })),
    [],
  );

  const value = useMemo<AppCtx>(
    () => ({ platform, repo, uiLang, setUiLang, t, err: (e) => describeError(e, t), confirm }),
    [platform, repo, uiLang, setUiLang, t, confirm],
  );

  const close = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  return (
    <Ctx.Provider value={value}>
      {props.children}
      {pending && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="alertdialog" aria-modal="true">
            <p>{pending.message}</p>
            <div className="row end">
              <button className="btn" onClick={() => close(false)}>
                {t("cancel")}
              </button>
              <button className="btn primary" onClick={() => close(true)} autoFocus>
                OK
              </button>
            </div>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
