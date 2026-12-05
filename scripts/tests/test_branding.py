import importlib.util
from pathlib import Path
import unittest
import shutil
from tempfile import TemporaryDirectory

spec = importlib.util.spec_from_file_location("branding", Path(__file__).parents[1] / "check-branding.py")
branding = importlib.util.module_from_spec(spec)
spec.loader.exec_module(branding)


class BrandingTests(unittest.TestCase):
    def test_wrong_logo_and_display_name_are_detected(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for path in ["apps/desktop/package.json", "apps/web/public", "assets/cinderdeck/prod", "assets/prod", "assets/dev/app-icon.icon", "assets/nightly/app-icon.icon"]:
                destination = root / path
                destination.parent.mkdir(parents=True, exist_ok=True)
                source = branding.ROOT / "agent-runtime" / path
                if source.is_dir():
                    shutil.copytree(source, destination)
                else:
                    shutil.copy(source, destination)
            self.assertEqual(branding.branding_errors(root), [])
            (root / "apps/desktop/package.json").write_text('{"productName":"T3 Code"}')
            (root / "apps/web/public/favicon.ico").write_bytes(b"wrong icon")
            self.assertEqual(len(branding.branding_errors(root)), 2)

    def test_composer_graphics_cannot_hide_vendor_artwork(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for path in ["apps/desktop/package.json", "apps/web/public", "assets/cinderdeck/prod", "assets/prod", "assets/dev/app-icon.icon", "assets/nightly/app-icon.icon"]:
                source = branding.ROOT / "agent-runtime" / path
                destination = root / path
                destination.parent.mkdir(parents=True, exist_ok=True)
                if source.is_dir():
                    shutil.copytree(source, destination)
                else:
                    shutil.copy(source, destination)
            self.assertEqual(branding.branding_errors(root), [])
            source = root / "assets/prod/app-icon.icon/Assets/cinderdeck.png"
            source.write_bytes(b"unapproved graphic")
            (source.parent / "text.svg").write_text('<svg><path d="M1 1"/></svg>')
            document = source.parent.parent / "icon.json"
            data = branding.json.loads(document.read_text())
            data["groups"][0]["layers"][0]["image-name"] = "text.svg"
            document.write_text(branding.json.dumps(data))
            self.assertEqual(len(branding.branding_errors(root)), 3)

    def test_unknown_wire_like_and_native_like_symbols_are_not_exempt(self):
        self.assertEqual(branding.violations("agent-runtime/packages/contracts/src/mcp.ts", '"t3_thread_launch"'), [])
        self.assertTrue(branding.violations("agent-runtime/packages/contracts/src/mcp.ts", '"t3_new_product"'))
        self.assertTrue(branding.violations("agent-runtime/apps/mobile/src/native/T3ComposerEditor.tsx", 'const name = "T3ComposerEditorPromo";'))

    def test_uppercase_internal_branding_cannot_hide_in_constant_names(self):
        for value in ("export const T3_CODE_DEVICE_TOOLS = [];", "T3_CODE_NEW_FEATURE"):
            self.assertTrue(branding.violations("agent-runtime/packages/provider-core/src/new.ts", value))
        self.assertEqual(branding.violations(
            "agent-runtime/packages/provider-core/src/new.ts", 'process.env.T3_ACP_MCP_NODE'), [])
        self.assertTrue(branding.violations(
            "agent-runtime/packages/provider-core/src/new.ts",
            'const T3_CODE_NEW_FEATURE = process.env.T3_ACP_MCP_NODE;'))

    def test_wrapped_and_typed_helper_declarations_are_detected(self):
        path = "agent-runtime/apps/web/src/new.ts"
        for declaration in ("const", "let", "var", "function", "class", "type", "interface", "enum"):
            for separator in (" ", "\n  "):
                content = f'export {declaration}{separator}T3_NEW_HELPER'
                self.assertTrue(branding.violations(path, content), content)
                self.assertEqual(branding.violations(path, content.replace("T3_NEW_HELPER", "CINDERDECK_NEW_HELPER")), [])
        self.assertEqual(branding.violations(path, 'const value = process.env.T3_ACP_MCP_NODE;'), [])

    def test_display_identity_cannot_use_compatibility_exceptions(self):
        for value in (
            'productName: "t3-code"',
            'appName: "t3code-dev"',
            '"displayName": "t3_code"',
            'CFBundleDisplayName = "t3code-preview"',
            'CFBundleName: "T3"',
        ):
            self.assertTrue(branding.violations("agent-runtime/apps/desktop/config.ts", value), value)
        self.assertEqual(branding.violations("agent-runtime/apps/desktop/config.ts", 'productName: "Cinderdeck"'), [])
        self.assertEqual(branding.violations("agent-runtime/apps/desktop/config.ts", 'scheme: "t3code-dev"'), [])

    def test_plist_names_cannot_borrow_scheme_exceptions(self):
        for key in ("CFBundleDisplayName", "CFBundleName", "CFBundleExecutable"):
            for value in ("T3", "t3-code", "t3code-dev", "t3code-preview"):
                xml = f"<key>{key}</key>\n<string>{value}</string>"
                self.assertTrue(branding.violations("resources/Info.plist", xml), xml)
            xml = f"<key>{key}</key>\n<string>Cinderdeck</string>"
            self.assertEqual(branding.violations("resources/Info.plist", xml), [])
        self.assertEqual(branding.violations("resources/Info.plist", "<key>CFBundleURLSchemes</key>\n<string>t3-code</string>"), [])

    def test_private_helper_binary_is_not_a_compatibility_token(self):
        for path in ("agent-runtime/native/resource-monitor/Cargo.toml", "agent-runtime/apps/server/src/resourceTelemetry/ResourceMonitorBinary.ts"):
            for value in ('name = "t3-resource-monitor"', 'return "t3-resource-monitor.exe";'):
                self.assertTrue(branding.violations(path, value), value)
            self.assertEqual(branding.violations(path, 'return "cinderdeck-resource-monitor";'), [])

    def test_android_app_name_cannot_borrow_scheme_exceptions(self):
        path = "agent-runtime/apps/mobile/android/app/src/main/res/values/strings.xml"
        for name in ("T3", "T3 Code", "t3-code-dev", "t3code-preview"):
            for attributes in ('name="app_name"', "translatable='false' name='app_name'"):
                xml = f"<string {attributes}>\n  {name}\n</string>"
                self.assertTrue(branding.violations(path, xml), xml)
        self.assertEqual(branding.violations(path, '<string name="app_name">Cinderdeck</string>'), [])
        self.assertEqual(branding.violations(path, '<string name="scheme">t3code-dev</string>'), [])

    def test_multiline_display_identity_cannot_borrow_compatibility_tokens(self):
        path = "agent-runtime/apps/web/src/NewPanel.tsx"
        for key in ("appName", "productName", "displayName", "CFBundleDisplayName", "CFBundleName"):
            for name in ("t3-code", "t3code-dev", "t3code-preview"):
                for separator in (":", "="):
                    content = f'{key}{separator}\n  "{name}"'
                    self.assertTrue(branding.violations(path, content), content)
            self.assertEqual(branding.violations(path, f'{key}:\n  "Cinderdeck"'), [])
        self.assertEqual(branding.violations(path, 'scheme:\n "t3-code"'), [])

    def test_display_channels_cannot_borrow_legacy_scheme_exceptions(self):
        for name in ("t3-code-nightly", "t3_code-beta-2", "t3-code-release"):
            for key in ("appName", "productName", "displayName", "CFBundleDisplayName", "CFBundleName"):
                content = f'{key}:\n  "{name}"'
                self.assertTrue(branding.violations("resources/app.config.ts", content), content)
            for key in ("CFBundleDisplayName", "CFBundleName", "CFBundleExecutable"):
                content = f"<key>{key}</key>\n<string>{name}</string>"
                self.assertTrue(branding.violations("resources/Info.plist", content), content)
            content = f'<string name="app_name">\n {name}\n</string>'
            self.assertTrue(branding.violations("resources/strings.xml", content), content)
        self.assertEqual(branding.violations("resources/app.config.ts", 'scheme: "t3-code-nightly"'), [])

    def test_html_product_titles_cannot_borrow_legacy_scheme_exceptions(self):
        for tag in ("title", "h1", "h2"):
            for name in ("t3-code", "t3code-dev", "t3_code-nightly"):
                content = f'<{tag} class="heading">\n {name}\n</{tag}>'
                self.assertTrue(branding.violations("resources/index.html", content), content)
            self.assertEqual(branding.violations("resources/index.html", f"<{tag}>Cinderdeck</{tag}>"), [])
        self.assertEqual(branding.violations("resources/index.html", '<a href="t3code://thread/1">Open thread</a>'), [])

    def test_uppercase_helper_declarations_use_owned_branding(self):
        for declaration in (
            "const T3_MCP_TOOLS = {};",
            "const CODEX_DIRECT_ONLY_T3_TOOLS = [];",
            'export const T3_CHAT_THEME_ID = "t3-chat";',
            'const T3_MCP_URL_ENV = "T3_MCP_URL";',
            "export const MOBILE_T3_HOME = resolved.home;",
        ):
            self.assertTrue(branding.violations("agent-runtime/packages/shared/src/helper.ts", declaration), declaration)
        self.assertEqual(branding.violations("agent-runtime/packages/shared/src/helper.ts", 'const CINDERDECK_MCP_URL_ENV = "T3_MCP_URL";'), [])
        fixture = "agent-runtime/apps/server/src/orchestration-v2/testkit/fixtures/simple/protocol.ts"
        self.assertEqual(branding.violations(fixture, "const T3_MCP_TOOLS = {};"), [])

    def test_help_links_do_not_borrow_legacy_scheme_exceptions(self):
        for value in (
            '"the-tunnel-works-but-t3-code-does-not-answer"',
            '"this-device-cant-reach-t3-connect"',
            '"t3-connect-returned-an-error"',
            '"https://example.com/guide#the-t3-connect-address-does-not-resolve"',
        ):
            self.assertTrue(branding.violations("agent-runtime/packages/contracts/src/environmentHttp.ts", value), value)
        self.assertEqual(branding.violations("resources/app.config.ts", 'scheme: "t3-code"'), [])

    def test_rejects_product_labels_urls_and_package_identity(self):
        for value in ('<h1>T3 Code</h1>', '<strong>T3</strong>', '"T3Code"', '"@t3tools/web"', '"https://app.t3.codes"'):
            self.assertTrue(branding.violations("agent-runtime/apps/web/src/NewPanel.tsx", value), value)

    def test_new_worktree_branches_must_use_owned_branding(self):
        path = "agent-runtime/packages/shared/src/git.ts"
        self.assertTrue(branding.violations(path, 'export const WORKTREE_BRANCH_PREFIX = "t3";'))
        self.assertEqual(branding.violations(path, 'export const WORKTREE_BRANCH_PREFIX = "cinderdeck";'), [])
        self.assertEqual(branding.violations(path, 'export const LEGACY_SHORT_WORKTREE_BRANCH_PREFIX = "t3";'), [])
        self.assertTrue(branding.violations(path, 'export const LEGACY_SHORT_WORKTREE_BRANCH_PREFIX = "t3"; const label = "T3 Code";'))

    def test_project_file_symbols_and_embedded_hook_names_use_owned_branding(self):
        path = "agent-runtime/packages/contracts/src/cinderdeckProjectFile.ts"
        for symbol in ("T3_PROJECT_FILE_NAME", "T3_PROJECT_FILE_SCHEMA_URL", "parseT3ProjectFile", "useT3ProjectFileScripts"):
            self.assertTrue(branding.violations(path, f'const {symbol} = "t3.json";'), symbol)
        self.assertTrue(branding.path_violations("agent-runtime/apps/web/src/hooks/useT3ProjectFileScripts.ts"))
        self.assertEqual(branding.violations(path, 'const CINDERDECK_PROJECT_FILE_NAME = "t3.json";'), [])
        self.assertEqual(branding.violations(path, 'const CINDERDECK_PROJECT_FILE_SCHEMA_URL = "https://t3.codes/schema/t3.json";'), [])

    def test_rejects_ordinary_symbols_and_paths(self):
        self.assertTrue(branding.violations("agent-runtime/apps/mobile/scripts/new.mts", 'name: "T3DeviceStream"'))
        self.assertTrue(branding.path_violations("agent-runtime/apps/web/src/T3PreviewPanel.tsx"))
        self.assertEqual(branding.violations("agent-runtime/apps/mobile/src/features/terminal/nativeTerminalModule.ts", 'const name = "T3TerminalSurface";'), [])
        self.assertTrue(branding.violations("agent-runtime/apps/mobile/src/features/terminal/nativeTerminalModule.ts", 'const name = "T3TerminalSurface"; const brand = "T3DeviceStream";'))

    def test_native_paths_only_exempt_registered_filenames(self):
        for path in (
            "agent-runtime/apps/mobile/modules/t3-terminal/ios/T3Promo.swift",
            "agent-runtime/apps/mobile/src/native/T3Promo.tsx",
            "agent-runtime/apps/mobile/modules/t3-terminal/t3-promo/T3TerminalNative.podspec",
            "agent-runtime/apps/mobile/modules/t3-new-product/index.ts",
        ):
            self.assertTrue(branding.path_violations(path), path)
        self.assertFalse(branding.path_violations(
            "agent-runtime/apps/mobile/src/native/T3ComposerEditor.ios.tsx"))

    def test_bare_brand_asset_and_module_paths_are_rejected(self):
        for path in (
            "assets/T3.png",
            "agent-runtime/apps/desktop/resources/t3.icns",
            "agent-runtime/apps/web/src/t3.ts",
            "agent-runtime/apps/web/public/t3/logo.svg",
        ):
            self.assertTrue(branding.path_violations(path), path)
        self.assertFalse(branding.path_violations("assets/cinderdeck-icon.png"))

    def test_disposable_names_are_not_storage_compatibility_exceptions(self):
        for content in (
            'fs.makeTempDirectoryScoped({ prefix: "t3-preview-" });',
            'NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-preview-"));',
            'fs.makeTempDirectoryScoped({\n  prefix: "t3-preview-",\n});',
        ):
            self.assertTrue(branding.violations("agent-runtime/apps/desktop/src/preview/NewService.ts", content))
        self.assertTrue(branding.violations("agent-runtime/apps/desktop/src/preview/NewService.test.ts", 'prefix: "t3-preview-",'))
        self.assertTrue(branding.violations("agent-runtime/apps/desktop/src/preview/NewService.test.ts", 'prefix: ".t3-preview-",'))
        self.assertEqual(branding.violations("agent-runtime/apps/desktop/src/preview/NewService.ts", 'fs.makeTempDirectoryScoped({ prefix: "cinderdeck-preview-" });'), [])

    def test_protocol_and_vendor_path_exemptions_stay_in_their_owned_roots(self):
        for path in (
            "agent-runtime/apps/web/src/_generated/T3Panel.tsx",
            "agent-runtime/apps/web/src/testkit/fixtures/T3Panel.tsx",
            "agent-runtime/apps/desktop/src/Vendor/T3Panel.ts",
            "agent-runtime/apps/web/src/Vendor/libghostty/T3Panel.tsx",
            "agent-runtime/packages/effect-acp/tools/_generated/T3Panel.ts",
        ):
            self.assertTrue(branding.path_violations(path), path)
        for path in (
            "agent-runtime/packages/effect-acp/src/_generated/T3Protocol.ts",
            "agent-runtime/packages/effect-codex-app-server/src/_generated/T3Protocol.ts",
            "agent-runtime/apps/server/src/orchestration-v2/testkit/fixtures/T3Transcript.json",
            "agent-runtime/native/libghostty-vt/T3Original.h",
        ):
            self.assertFalse(branding.path_violations(path), path)

    def test_parser_benchmark_comments_do_not_exempt_upstream_branding(self):
        path = "agent-runtime/apps/server/src/pullRequest/gitHubPullRequestJson.ts"
        self.assertTrue(branding.violations(path, "// Measured against pingdotgg/t3code"))
        self.assertTrue(branding.violations(path, 'const upstream = "https://github.com/pingdotgg/t3code";'))

    def test_user_agent_fixture_does_not_exempt_adjacent_branding(self):
        path = "agent-runtime/apps/desktop/src/preview/BrowserSession.test.ts"
        fixture = '"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code(Alpha)/0.0.33 Chrome/146.0.7680.216 Electron/41.5.0 Safari/537.36";'
        self.assertEqual(branding.violations(path, fixture), [])
        self.assertTrue(branding.violations(path, fixture + ' const brand = "T3 Code";'))

    def test_compatibility_tokens_do_not_exempt_other_copy(self):
        self.assertEqual(branding.violations("agent-runtime/packages/client-runtime/src/store.ts", 'const key = "t3code:renderer-state:v8";'), [])
        self.assertTrue(branding.violations("agent-runtime/packages/client-runtime/src/store.ts", 'const key = "t3code:renderer-state:v8"; const label = "T3 Code";'))

    def test_paths_and_identities_cannot_hide_as_storage_keys(self):
        self.assertTrue(branding.path_violations("agent-runtime/apps/web/src/T3CodePanel.tsx"))
        self.assertFalse(branding.path_violations("agent-runtime/apps/mobile/modules/t3-terminal/ios/T3TerminalModule.swift"))
        self.assertTrue(branding.violations("agent-runtime/apps/web/src/NewPanel.tsx", '"https://github.com/example/t3code.git"'))
        self.assertTrue(branding.violations("agent-runtime/apps/mobile/app.config.ts", '"com.t3tools.mobile"'))

    def test_fixture_import_aliases_cannot_exempt_product_imports(self):
        line = '"@t3tools/contracts": ["../../packages/contracts/src/index.ts"],'
        self.assertEqual(branding.violations("agent-runtime/apps/server/tsconfig.json", line), [])
        self.assertTrue(branding.violations("agent-runtime/apps/server/src/new.ts", line))
        self.assertTrue(branding.violations("agent-runtime/apps/server/tsconfig.json", line + ' "T3 Code"'))

    def test_worktree_prefix_exception_only_covers_the_exact_compatibility_declaration(self):
        line = 'export const LEGACY_WORKTREE_BRANCH_PREFIX = "t3code";'
        self.assertEqual(branding.violations("agent-runtime/packages/shared/src/git.ts", line), [])
        self.assertTrue(branding.violations("agent-runtime/apps/web/src/new.ts", line))
        self.assertTrue(branding.violations("agent-runtime/packages/shared/src/git.ts", line + ' const brand = "T3 Code";'))

    def test_credential_exception_is_only_for_the_persisted_owner(self):
        path = "agent-runtime/packages/contracts/src/providerSetup.ts"
        self.assertEqual(branding.violations(path, 'credentialOwner: Schema.Literals(["provider", "t3"]),'), [])
        self.assertTrue(branding.violations(path, 'const label = "t3";'))

    def test_native_abi_does_not_exempt_product_copy(self):
        path = "agent-runtime/apps/mobile/modules/t3-terminal/ios/T3TerminalNative.swift"
        self.assertEqual(branding.violations(path, 'class T3TerminalNative {}'), [])
        self.assertTrue(branding.violations(path, 'let label = "T3 Code"'))

    def test_lowercase_product_identity_cannot_hide_behind_compatibility(self):
        path = "agent-runtime/apps/web/src/NewPanel.tsx"
        for line in ('const product = "t3code";', 'const url = "https://example.com/t3code";', 'const t3code = {};'):
            self.assertTrue(branding.violations(path, line), line)
        for token in ("t3code-client.db", "t3code://thread/1", "t3code:renderer-state:v8"):
            line = f'const key = "{token}";'
            self.assertEqual(branding.violations(path, line), [], token)
            self.assertTrue(branding.violations(path, line + ' const product = "t3code";'), token)

    def test_lowercase_identifiers_help_and_demo_urls_are_rejected(self):
        for text in ('const t3 = {};', 'const t3Panel = {};', '"t3dotgg/fleet"', '"t3chat"', '"Run t3 theme set"', '"https://demo.t3.sh"'):
            self.assertTrue(branding.violations("agent-runtime/apps/web/src/NewPanel.tsx", text))

    def test_protocol_tokens_and_exact_legacy_lines_do_not_exempt_adjacent_branding(self):
        path = "agent-runtime/packages/contracts/src/environmentHttp.ts"
        self.assertEqual(branding.violations(path, '"/.well-known/t3/environment"'), [])
        self.assertTrue(branding.violations(path, '"/.well-known/t3/environment"; const t3 = {};'))
        path = "agent-runtime/apps/server/src/cli/launcher.ts"
        line = 'const shimPath = path.join(directory, "t3.cmd");'
        self.assertEqual(branding.violations(path, line), [])
        self.assertTrue(branding.violations(path, line + ' const brand = "t3";'))

    def test_legal_looking_text_cannot_hide_product_copy(self):
        path = "agent-runtime/apps/web/src/NewPanel.tsx"
        self.assertTrue(branding.violations(path, 'const label = "Copyright T3 Code";'))
        podspec = "agent-runtime/apps/mobile/modules/t3-terminal/T3TerminalNative.podspec"
        notice = "s.author = { 'T3 Tools' => 'hello@t3tools.com' }"
        self.assertEqual(branding.violations(podspec, notice), [])
        self.assertTrue(branding.violations(podspec, notice + '; label = "T3 Code"'))
        self.assertTrue(branding.violations(podspec, 's.author = "T3 Code"'))

    def test_preserves_original_notices_and_recorded_protocol_data(self):
        self.assertEqual(branding.violations("agent-runtime/LICENSE", "Copyright (c) 2026 T3 Tools Inc."), [])
        self.assertEqual(branding.violations("agent-runtime/apps/server/src/orchestration-v2/testkit/fixtures/simple/codex_transcript.ndjson", '{"input":"T3 Code"}'), [])
        self.assertTrue(branding.violations("agent-runtime/apps/server/src/NewService.ts", 'const label = "T3 Code"'))

    def test_replay_exception_is_only_the_original_identity_comparison(self):
        path = "agent-runtime/packages/effect-codex-app-server/src/replay.ts"
        line = 'const legacyClient = clientInfo.name === "T3 Code" && clientInfo.title === "T3 Code";'
        self.assertEqual(branding.violations(path, line), [])
        self.assertTrue(branding.violations(path, 'const label = "T3 Code";'))
        self.assertTrue(branding.violations(path, line + ' const label = "T3 Code";'))

    def test_source_attribution_fixture_does_not_allow_other_vendor_urls(self):
        path = "agent-runtime/scripts/lib/third-party-licenses.test.ts"
        self.assertEqual(branding.violations(path, '"https://github.com/Yash-Singh1/ghostty/tree/t3code/custom-io-ordered-feed",'), [])
        self.assertTrue(branding.violations(path, '"https://github.com/pingdotgg/t3code",'))
        self.assertTrue(branding.violations(path, 'const label = "T3 Code";'))

    def test_oauth_exception_does_not_allow_new_labels(self):
        path = "agent-runtime/apps/server/src/provider/acp/GrokAcpSupport.ts"
        self.assertEqual(branding.violations(path, 'const CINDERDECK_OAUTH_REFERRER = "t3code";'), [])
        self.assertTrue(branding.violations(path, 'const label = "T3 Code";'))
        self.assertTrue(branding.violations(path, 'const label = "t3code";'))


if __name__ == "__main__":
    unittest.main()
