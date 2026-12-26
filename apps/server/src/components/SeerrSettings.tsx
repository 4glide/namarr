import { msg } from "@namarr/core/i18n";
import { useMutation } from "@tanstack/react-query";
import { type getSettingsFn, testSeerrConnection } from "~/functions/library.functions";
import { useLocalize } from "~/lib/i18n";
import * as m from "~/paraglide/messages";
import type { SeerrCheckResult } from "~/server/seerr-check.server";
import { Button, cx, Field, inputClass } from "./ui";

type Props = {
  saving: boolean;
  initial: Pick<Awaited<ReturnType<typeof getSettingsFn>>, "seerr" | "hasSeerrToken" | "seerrUrlOverride" | "seerrTokenOverride">;
  seerrUrl: string;
  savedUrl: string;
  seerrToken: string;
  setSeerrUrl: (value: string) => void;
  setSeerrToken: (value: string) => void;
};

export function SeerrSettings({ saving, initial, seerrUrl, savedUrl, seerrToken, setSeerrUrl, setSeerrToken }: Props) {
  const localize = useLocalize();
  const check = useMutation({
    mutationFn: async (): Promise<SeerrCheckResult> => {
      try {
        return await testSeerrConnection();
      } catch (error) {
        const reason = error instanceof Error && error.message.includes("\u0002") ? error.message : msg("seerr_test_setup");
        return { ok: false, stage: "setup", reason };
      }
    },
  });
  const changed = !!seerrToken || seerrUrl !== savedUrl;
  const result = check.data;
  const seerr = initial.seerr;
  const seerrDiagnosticMessage =
    seerr.diagnostic?.category === "credentials" ? m.settings_error_seerrToken() : m.settings_error_seerrDestination();

  const http = initial.seerrUrlOverride ? seerr.transport === "internal-http" : /^http:\/\//i.test(seerrUrl.trim());
  const tokenHint = initial.seerrTokenOverride ? m.settings_seerrServerToken() : m.settings_seerrKeyHint();

  function statusText() {
    if (changed) {
      if (seerrToken === "-" && initial.hasSeerrToken) return m.settings_seerrRemoving();
      if (!initial.seerrUrlOverride && !seerrUrl.trim()) return m.settings_seerrEnterUrl();
      if (!initial.seerrTokenOverride && !initial.hasSeerrToken && (!seerrToken || seerrToken === "-")) return m.settings_seerrEnterToken();
      return m.settings_seerrApply();
    }
    if (check.isPending) return m.settings_seerrTesting();
    if (!result) return m.settings_seerrNotTested();
    return result.ok ? m.settings_seerrTested({ version: result.version }) : localize(result.reason);
  }

  return (
    <div data-testid="seerr-settings" className="flex flex-col gap-3">
      <div
        data-testid="seerr-compact-controls"
        className="flex flex-col gap-3 lg:flex-row lg:flex-nowrap lg:items-end lg:whitespace-nowrap"
      >
        <div className="min-w-0 flex-1 basis-0">
          <Field label={m.settings_seerrUrl()} htmlFor="s-seerr-url">
            <input
              id="s-seerr-url"
              readOnly={saving}
              type="url"
              placeholder="https://seerr.example.net"
              aria-describedby={initial.seerrUrlOverride ? "seerr-url-override" : undefined}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className={inputClass}
              value={seerrUrl}
              onChange={(e) => {
                setSeerrUrl(e.target.value);
                check.reset();
              }}
            />
          </Field>
        </div>
        <div className="min-w-0 flex-1 basis-0">
          <Field label={m.settings_seerrToken()} htmlFor="s-seerr-token">
            <input
              id="s-seerr-token"
              readOnly={saving}
              type="password"
              aria-describedby="seerr-token-help"
              autoComplete="off"
              className={inputClass}
              placeholder={initial.hasSeerrToken ? "••••" : tokenHint}
              value={seerrToken}
              onChange={(e) => {
                setSeerrToken(e.target.value);
                check.reset();
              }}
            />
          </Field>
        </div>
        <div className="shrink-0">
          <Button
            onClick={() => check.mutate()}
            disabled={saving || check.isPending || changed}
            aria-busy={check.isPending}
            aria-describedby="seerr-test-status"
          >
            {m.settings_seerrTest()}
          </Button>
        </div>
      </div>
      {initial.seerrUrlOverride && (
        <p id="seerr-url-override" className="m-0 text-xs">
          {m.settings_seerrUrlOverride()}
        </p>
      )}
      <div id="seerr-token-help" className={initial.hasSeerrToken || initial.seerrTokenOverride ? "text-xs text-muted" : "sr-only"}>
        {initial.seerrTokenOverride && <p className="m-0">{m.settings_seerrTokenOverride()}</p>}
        {initial.hasSeerrToken ? (
          <p className="m-0" data-testid="seerr-stored-token">
            {m.settings_keyStored({ masked: "••••" })}
          </p>
        ) : (
          !initial.seerrTokenOverride && tokenHint
        )}
      </div>
      {!changed && seerr.state === "invalid" && (
        <div role="alert" className="text-sm" data-testid="seerr-setup-feedback">
          <p className="m-0">{m.seerr_test_setup()}</p>
          <p className="m-0">{seerrDiagnosticMessage}</p>
        </div>
      )}
      {http && (
        <p role="alert" className="m-0 text-sm">
          {m.settings_seerrCleartext()}
        </p>
      )}
      <div
        id="seerr-test-status"
        role="status"
        aria-live="polite"
        aria-label={m.settings_seerrTestStatus()}
        data-stage={result && !result.ok ? result.stage : undefined}
        className={cx("text-[13px]", !result ? "text-muted" : result.ok ? "text-ok" : "text-danger")}
      >
        {statusText()}
      </div>
    </div>
  );
}
