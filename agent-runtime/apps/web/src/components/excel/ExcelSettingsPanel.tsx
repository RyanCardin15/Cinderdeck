import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EXCEL_APP_NAME,
  EXCEL_EXTERNAL_APP,
  resolveExternalAppProfiles,
  type ExternalAppProfile,
  type MacPermissionsStatus,
} from "@t3tools/contracts/excel";
import type { SystemSettingsPane } from "@t3tools/contracts/ipc";
import { T, useGT, useMessages } from "gt-react";
import {
  Check,
  Copy,
  FileSpreadsheet,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import { useId, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Switch } from "~/components/ui/switch";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { excelEnvironment, useIsLocalExcelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { EXCEL_DEV_EXTRAS_COMMAND } from "./excelHelpers";

function makeProfileId(name: string, existingIds: ReadonlySet<string>): string {
  const base =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "custom-app";
  let candidate = base;
  let suffix = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export function ExcelSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const formIdPrefix = useId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isLocalEnvironment = useIsLocalExcelEnvironment(primaryEnvironmentId);
  const rawProfiles = useClientSettings((settings) => settings.externalAppProfiles);
  const profiles = resolveExternalAppProfiles(rawProfiles);
  const excelProfile = profiles[0] ?? EXCEL_EXTERNAL_APP;
  const customProfiles = profiles.slice(1);

  const serverSettings = usePrimarySettings();
  const updateServerSettings = useUpdatePrimarySettings();
  const everyAppAllowed =
    serverSettings.enableAgentComputerAccess && serverSettings.computerUseAllowAllApps;
  const agentsAllowed =
    everyAppAllowed ||
    (serverSettings.enableAgentComputerAccess &&
      serverSettings.computerUseAllowedApps.includes(EXCEL_APP_NAME));
  const handleAgentsAllowed = (allowed: boolean) => {
    const others = serverSettings.computerUseAllowedApps.filter((app) => app !== EXCEL_APP_NAME);
    updateServerSettings(
      allowed
        ? {
            enableAgentComputerAccess: true,
            computerUseAllowedApps: [...others, EXCEL_APP_NAME],
          }
        : { computerUseAllowedApps: others },
    );
  };

  const permissionsCmd = useAtomCommand(excelEnvironment.permissions, { reportFailure: false });
  const [permissionsState, setPermissionsState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly status: MacPermissionsStatus;
  } | null>(null);
  const [checkingPermissions, setCheckingPermissions] = useState(false);
  const [permissionErrorState, setPermissionErrorState] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly message: string;
  } | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);

  const permissions =
    primaryEnvironmentId !== null && permissionsState?.environmentId === primaryEnvironmentId
      ? permissionsState.status
      : null;
  const permissionError =
    permissionErrorState !== null && permissionErrorState.environmentId === primaryEnvironmentId
      ? permissionErrorState.message
      : null;

  const [newName, setNewName] = useState("");
  const [newAppFilter, setNewAppFilter] = useState("");
  const [newIncludeInspector, setNewIncludeInspector] = useState(false);
  const [newInspectorFilter, setNewInspectorFilter] = useState("Web Inspector");
  const [profileFormError, setProfileFormError] = useState<string | null>(null);

  const persistProfiles = (nextProfiles: ReadonlyArray<ExternalAppProfile>) => {
    void updateClientSettings({ externalAppProfiles: [...nextProfiles] });
  };

  const handleToggleProfile = (id: string, enabled: boolean) => {
    persistProfiles(
      profiles.map((profile) => (profile.id === id ? { ...profile, enabled } : profile)),
    );
  };

  const handleUpdateProfileField = (id: string, patch: Partial<Omit<ExternalAppProfile, "id">>) => {
    persistProfiles(
      profiles.map((profile) => (profile.id === id ? { ...profile, ...patch } : profile)),
    );
  };

  const handleRemoveProfile = (id: string) => {
    if (id === EXCEL_EXTERNAL_APP.id) return;
    persistProfiles(profiles.filter((profile) => profile.id !== id));
  };

  const handleAddProfile = () => {
    const trimmedName = newName.trim();
    const trimmedFilter = newAppFilter.trim();
    if (!trimmedName) {
      setProfileFormError(gt`Enter a profile display name.`);
      return;
    }
    if (!trimmedFilter) {
      setProfileFormError(gt`Enter a macOS bundle ID or window app filter.`);
      return;
    }
    if (profiles.length >= 16) {
      setProfileFormError(gt`At most 16 external app profiles are supported.`);
      return;
    }
    setProfileFormError(null);
    const existingIds = new Set(profiles.map((profile) => profile.id));
    const created: ExternalAppProfile = {
      id: makeProfileId(trimmedName, existingIds),
      name: trimmedName,
      enabled: true,
      applicationFilter: trimmedFilter,
      includeInspector: newIncludeInspector,
      inspectorFilter: newIncludeInspector ? newInspectorFilter.trim() || "Web Inspector" : "",
    };
    persistProfiles([...profiles, created]);
    setNewName("");
    setNewAppFilter("");
    setNewIncludeInspector(false);
    setNewInspectorFilter("Web Inspector");
  };

  const handleCopyDevExtras = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(EXCEL_DEV_EXTRAS_COMMAND).then(
      () => {
        setCopiedCommand(true);
        window.setTimeout(() => setCopiedCommand(false), 1800);
      },
      () => undefined,
    );
  };

  const handleCheckPermissions = async () => {
    if (!primaryEnvironmentId) {
      setPermissionErrorState({
        environmentId: null,
        message: gt`Connect to the local Cinderdeck environment to check macOS permissions.`,
      });
      return;
    }
    const targetEnvId = primaryEnvironmentId;
    setCheckingPermissions(true);
    setPermissionErrorState(null);
    const result = await permissionsCmd({
      environmentId: targetEnvId,
      input: {},
    });
    setCheckingPermissions(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setPermissionErrorState({
        environmentId: targetEnvId,
        message:
          (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
          gt`Could not check macOS capture permissions.`,
      });
      return;
    }
    setPermissionsState({ environmentId: targetEnvId, status: result.value });
  };

  const openSystemSettingsPane = (pane: SystemSettingsPane) => {
    setPermissionErrorState(null);
    if (!isLocalEnvironment) {
      setPermissionErrorState({
        environmentId: primaryEnvironmentId,
        message: gt`Open macOS System Settings -> Privacy & Security on the remote Mac running Excel.`,
      });
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) {
      setPermissionErrorState({
        environmentId: primaryEnvironmentId,
        message: gt`Open macOS System Settings -> Privacy & Security on your Mac.`,
      });
      return;
    }
    void localApi.shell.openSystemSettings(pane).catch(() => {
      setPermissionErrorState({
        environmentId: primaryEnvironmentId,
        message: gt`Couldn't open System Settings automatically. Open System Settings -> Privacy & Security on your Mac.`,
      });
    });
  };

  const disabledLabel = gt`disabled`;

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="excel-integration"
        title={gt`Excel & Desktop Window Integration`}
        icon={<FileSpreadsheet className="size-4 text-success" />}
        description={gt`Mirror Microsoft Excel workbooks and undocked Office.js Web Inspector windows in Cinderdeck, stream live telemetry, and run benchmarks.`}
      >
        <SettingsRow
          id="excel-enabled"
          title={gt`Enable Excel integration`}
          description={gt`Show Excel as an enabled desktop integration profile for Cinderdeck panels and agent tools.`}
          devicePreference
          control={
            <Switch
              checked={excelProfile.enabled}
              onCheckedChange={(checked) => handleToggleProfile(excelProfile.id, checked)}
              aria-label={gt`Enable Excel integration`}
            />
          }
        />

        <SettingsRow
          id="excel-agents"
          title={gt`Let agents use open workbooks`}
          description={
            everyAppAllowed
              ? gt`On, because Computer use allows every app.`
              : gt`Agents can read and edit any workbook open in Excel. This turns on Computer use and adds Microsoft Excel to its allowed apps.`
          }
          control={
            <Switch
              checked={agentsAllowed}
              disabled={everyAppAllowed}
              onCheckedChange={handleAgentsAllowed}
              aria-label={gt`Let agents use open workbooks`}
            />
          }
        />

        <SettingsRow
          id="excel-web-inspector-extras"
          title={gt`Enable Excel Web Inspector developer extras`}
          description={gt`Run this macOS Terminal command once and restart Microsoft Excel so right-clicking an Office.js taskpane offers Inspect Element.`}
          control={
            <Button size="xs" variant="outline" onClick={handleCopyDevExtras}>
              {copiedCommand ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copiedCommand ? <T>Copied</T> : <T>Copy command</T>}
            </Button>
          }
        >
          <div className="px-3 pb-3 sm:px-4">
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
              <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">
                {EXCEL_DEV_EXTRAS_COMMAND}
              </code>
            </div>
          </div>
        </SettingsRow>

        <SettingsRow
          id="excel-macos-permissions"
          title={gt`macOS capture & input permissions`}
          description={gt`Cinderdeck requires macOS Screen Recording permission to mirror Excel windows and Accessibility permission for opt-in interactive control.`}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={checkingPermissions}
              onClick={() => void handleCheckPermissions()}
            >
              {checkingPermissions ? (
                <RefreshCw className="size-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="size-3.5" />
              )}
              <T>Check permissions</T>
            </Button>
          }
        >
          <div className="space-y-2 px-3 pb-3 sm:px-4">
            {permissionError ? (
              <Alert variant="error" size="compact">
                <AlertTitle>
                  <T>Permission check failed</T>
                </AlertTitle>
                <AlertDescription>{permissionError}</AlertDescription>
              </Alert>
            ) : null}

            {permissions ? (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                <Badge variant={permissions.helperAvailable ? "success" : "error"} size="sm">
                  {permissions.helperAvailable ? (
                    <T>Mac Helper: Ready</T>
                  ) : (
                    <T>Mac Helper: Unavailable</T>
                  )}
                </Badge>
                <Badge variant={permissions.screenRecording ? "success" : "warning"} size="sm">
                  {permissions.screenRecording ? (
                    <T>Screen Recording: Granted</T>
                  ) : (
                    <T>Screen Recording: Missing</T>
                  )}
                </Badge>
                <Badge variant={permissions.accessibility ? "success" : "warning"} size="sm">
                  {permissions.accessibility ? (
                    <T>Accessibility: Granted</T>
                  ) : (
                    <T>Accessibility: Missing</T>
                  )}
                </Badge>
                {!permissions.screenRecording ? (
                  <Button
                    size="micro"
                    variant="warning-outline"
                    onClick={() => openSystemSettingsPane("screen-recording")}
                  >
                    <T>Screen Recording Settings</T>
                  </Button>
                ) : null}
                {!permissions.accessibility ? (
                  <Button
                    size="micro"
                    variant="warning-outline"
                    onClick={() => openSystemSettingsPane("accessibility")}
                  >
                    <T>Accessibility Settings</T>
                  </Button>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>
                  Click <span className="font-medium text-foreground">Check permissions</span> to
                  verify Screen Recording and Accessibility status on this Mac.
                </T>
              </p>
            )}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        id="excel-external-app-profiles"
        title={gt`External App Profiles`}
        description={gt`Configure which macOS apps Cinderdeck discovers in the Excel & Window panel. Microsoft Excel is always pinned first.`}
      >
        {/* Pinned Excel profile */}
        <SettingsRow
          title={
            <span className="flex items-center gap-2">
              <span>{excelProfile.name}</span>
              <Badge variant="secondary" size="sm">
                <T>Pinned</T>
              </Badge>
            </span>
          }
          description={gt`Bundle or app filter: ${{ appFilter: excelProfile.applicationFilter }} · Inspector filter: ${{ inspectorFilter: excelProfile.inspectorFilter || disabledLabel }}`}
          devicePreference
          control={
            <Badge variant={excelProfile.enabled ? "success" : "secondary"} size="sm">
              {excelProfile.enabled ? <T>Enabled</T> : <T>Disabled</T>}
            </Badge>
          }
        />

        {/* Custom profiles */}
        {customProfiles.map((profile) => {
          const appFilterId = `${formIdPrefix}-${profile.id}-app`;
          const inspectorFilterId = `${formIdPrefix}-${profile.id}-inspector`;
          return (
            <SettingsRow
              key={profile.id}
              title={profile.name}
              description={
                profile.includeInspector
                  ? gt`Filter: ${{ appFilter: profile.applicationFilter }} · Inspector: ${{ inspectorFilter: profile.inspectorFilter || "Web Inspector" }}`
                  : gt`Filter: ${{ appFilter: profile.applicationFilter }}`
              }
              devicePreference
              control={
                <div className="flex items-center gap-2">
                  <Switch
                    checked={profile.enabled}
                    onCheckedChange={(checked) => handleToggleProfile(profile.id, checked)}
                    aria-label={gt`Toggle ${{ name: profile.name }} profile`}
                  />
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    onClick={() => handleRemoveProfile(profile.id)}
                    aria-label={gt`Remove ${{ name: profile.name }} profile`}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              }
            >
              <div className="space-y-2 px-3 pb-3 sm:px-4">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={appFilterId}>
                      <T>Bundle ID or App Name</T>
                    </Label>
                    <Input
                      id={appFilterId}
                      size="compact"
                      dir="ltr"
                      value={profile.applicationFilter}
                      onChange={(event) =>
                        handleUpdateProfileField(profile.id, {
                          applicationFilter: event.currentTarget.value,
                        })
                      }
                      aria-label={gt`${{ name: profile.name }} application filter`}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={inspectorFilterId}>
                      <T>Inspector Window Filter</T>
                    </Label>
                    <Input
                      id={inspectorFilterId}
                      size="compact"
                      value={profile.inspectorFilter}
                      disabled={!profile.includeInspector}
                      onChange={(event) =>
                        handleUpdateProfileField(profile.id, {
                          inspectorFilter: event.currentTarget.value,
                        })
                      }
                      placeholder={gt`Web Inspector`}
                      aria-label={gt`${{ name: profile.name }} inspector filter`}
                    />
                  </div>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Switch
                    size="sm"
                    checked={profile.includeInspector}
                    onCheckedChange={(checked) =>
                      handleUpdateProfileField(profile.id, {
                        includeInspector: checked,
                        inspectorFilter: checked ? profile.inspectorFilter || "Web Inspector" : "",
                      })
                    }
                    aria-label={gt`Include undocked Web Inspector for ${{ name: profile.name }}`}
                  />
                  <span>
                    <T>Include undocked Web Inspector window</T>
                  </span>
                </label>
              </div>
            </SettingsRow>
          );
        })}

        {/* Add new profile form */}
        <SettingsRow
          title={gt`Add custom Mac app profile`}
          description={gt`Track additional macOS applications (for example Word, PowerPoint, or custom WebKit hosts) alongside Excel.`}
          devicePreference
        >
          <div className="space-y-3 px-3 pb-3 sm:px-4">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${formIdPrefix}-new-name`}>
                  <T>Display name</T>
                </Label>
                <Input
                  id={`${formIdPrefix}-new-name`}
                  size="compact"
                  value={newName}
                  onChange={(event) => setNewName(event.currentTarget.value)}
                  placeholder={gt`e.g. Microsoft Word`}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${formIdPrefix}-new-filter`}>
                  <T>Bundle ID or app filter</T>
                </Label>
                <Input
                  id={`${formIdPrefix}-new-filter`}
                  size="compact"
                  dir="ltr"
                  value={newAppFilter}
                  onChange={(event) => setNewAppFilter(event.currentTarget.value)}
                  placeholder={gt`e.g. com.microsoft.Word`}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  size="sm"
                  checked={newIncludeInspector}
                  onCheckedChange={setNewIncludeInspector}
                />
                <span>
                  <T>Include undocked Web Inspector window</T>
                </span>
              </label>

              {newIncludeInspector ? (
                <div className="w-48">
                  <Input
                    size="compact"
                    value={newInspectorFilter}
                    onChange={(event) => setNewInspectorFilter(event.currentTarget.value)}
                    placeholder={gt`Web Inspector`}
                    aria-label={gt`New profile inspector filter`}
                  />
                </div>
              ) : null}

              <Button
                size="xs"
                variant="outline"
                onClick={handleAddProfile}
                disabled={profiles.length >= 16}
              >
                <Plus className="size-3.5" />
                <T>Add profile</T>
              </Button>
            </div>

            {profileFormError ? (
              <p className={cn("text-xs text-destructive")}>{profileFormError}</p>
            ) : null}
          </div>
        </SettingsRow>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
