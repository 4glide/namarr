import { msg } from "@namarr/core/i18n";
import { useMutation } from "@tanstack/react-query";
import { type getSettingsFn, testSeerrConnection } from "~/functions/library.functions";
import { useLocalize } from "~/lib/i18n";
import * as m from "~/paraglide/messages";
import type { SeerrCheckResult } from "~/server/seerr-check.server";
import { Button, cx, Field, inputClass } from "./ui";

type Props = {
  initial: Pick<Awaited<ReturnType<typeof getSettingsFn>>, "seerr" | "hasSeerrToken" | "seerrUrlOverride" | "seerrTokenOverride">;
  seerrUrl: string;
  savedUrl: string;
  seerrToken: string;
  setSeerrUrl: (value: string) => void;
  setSeerrToken: (value: string) => void;
};

export function SeerrSettings({ initial, seerrUrl, savedUrl, seerrToken, setSeerrUrl, setSeerrToken }: Props) {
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
  const seerrCheck = check.isPending ? "pending" : (check.data ?? "idle");
  const seerr = initial.seerr;
  const seerrDiagnosticMessage =
    seerr.diagnostic?.category === "credentials" ? m.settings_error_seerrToken() : m.settings_error_seerrDestination();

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
              type="url"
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
              type="password"
              autoComplete="off"
              className={inputClass}
              placeholder={initial.hasSeerrToken ? "••••" : m.settings_tokenOptional()}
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
            disabled={seerrCheck === "pending" || !!seerrToken || seerrUrl !== savedUrl}
            aria-busy={check.isPending}
            aria-describedby="seerr-test-status"
          >
            {m.settings_seerrTest()}
          </Button>
        </div>
      </div>
      <p className="m-0 text-xs text-muted">{m.settings_seerrApply()}</p>
      {initial.seerrUrlOverride && <p className="m-0 text-xs">{m.settings_seerrUrlOverride()}</p>}
      {initial.seerrTokenOverride && <p className="m-0 text-xs">{m.settings_seerrTokenOverride()}</p>}
      {initial.hasSeerrToken && (
        <p className="m-0 text-xs" data-testid="seerr-stored-token">
          {m.settings_keyStored({ masked: "••••" })}
        </p>
      )}
      {seerr.state === "invalid" && (
        <div role="alert" className="text-sm" data-testid="seerr-setup-feedback">
          <p className="m-0">{m.seerr_test_setup()}</p>
          <p className="m-0">{seerrDiagnosticMessage}</p>
        </div>
      )}
      {seerr.destination && seerr.transport === "internal-http" && (
        <p role="alert" className="m-0 text-sm">
          {m.settings_seerrCleartext()}
        </p>
      )}
      <div
        id="seerr-test-status"
        role="status"
        aria-live="polite"
        aria-label={m.settings_seerrTestStatus()}
        data-stage={seerrCheck !== "idle" && seerrCheck !== "pending" && !seerrCheck.ok ? seerrCheck.stage : undefined}
        className={cx("text-[13px]", typeof seerrCheck === "string" ? "text-muted" : seerrCheck.ok ? "text-ok" : "text-danger")}
      >
        {seerrCheck === "pending"
          ? m.settings_seerrTesting()
          : seerrCheck === "idle"
            ? m.settings_seerrNotTested()
            : seerrCheck.ok
              ? m.settings_seerrTested({ version: seerrCheck.version })
              : localize(seerrCheck.reason)}
      </div>
    </div>
  );
}
