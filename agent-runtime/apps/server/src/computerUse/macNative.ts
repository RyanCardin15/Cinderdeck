// oxlint-disable effecttsgo/node-builtin-import -- Loaded only by the isolated native worker.
/**
 * Direct macOS FFI via koffi with balanced CoreFoundation ownership: per-process events,
 * window list, menu bar, hit test, batched AX reads, and zero-disk window capture.
 */
import type * as Koffi from "koffi";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";
import { type AxPrimitives, makeAxTree } from "./axTree.ts";
import { sameWindowBounds } from "./pointerTarget.ts";

// A single-executable server resolves packages on disk only through `require`.
const requireNative = NodeModule.createRequire(import.meta.url);

type Rect = { x: number; y: number; width: number; height: number };
type Point = { readonly x: number; readonly y: number };
/** Opaque native pointer (CoreFoundation, CoreGraphics, Accessibility, or ImageIO handle). */
type CfRef = object;
/** A CGImage the holder releases. */
type NativeImage = { readonly ref: CfRef; readonly release: () => void };

type NativeWindow = {
  readonly id: number;
  readonly pid: number;
  readonly layer: number;
  readonly bounds: Rect;
};
/** The window server's front app: its pid, and its process serial number to bring it back. */
export type FrontProcess = { readonly pid: number; readonly psn: bigint };
export type MenuItem = {
  readonly title: string | null;
  readonly enabled: boolean;
  /** The key equivalent: its character, or only a virtual key code for keys such as Escape. */
  readonly shortcut: {
    readonly character: string | null;
    readonly keyCode?: number;
    readonly mask: number;
  } | null;
  readonly press: () => boolean;
  readonly children: () => MenuItem[];
  /** Whether the item opens a submenu, even one AppKit fills only when it opens. */
  readonly hasSubmenu: () => boolean;
};
export type PointerWindow = { readonly id: number; readonly bounds: Rect };
export type ListedWindow = {
  readonly id: number;
  readonly app: string;
  readonly title: string | null;
  readonly bounds: Rect;
};
export type WindowImageFormat = "png" | "jpeg";
export type WindowImageResult = {
  readonly data: Buffer;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
};

const INK_WIDTH = 480;
const INK_STEP = 36;
const INK_EDGES = 12;
/** The share of an image below which a region is always read. */
const SMALL_REGION = 0.05;

const LIBRARIES = {
  cf: "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
  cg: "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
  ax: "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  c: "/usr/lib/libSystem.B.dylib",
  sl: "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
  io: "/System/Library/Frameworks/ImageIO.framework/ImageIO",
  hi: "/System/Library/Frameworks/Carbon.framework/Carbon",
} as const;

/** CGEventField values AppKit reads when it cannot ask the window server about an event. */
const FIELD = {
  clickState: 1,
  sourcePid: 41,
  windowNumber: 51,
  /** The subtype of an AppKit-defined event, stored twice by +[NSEvent otherEventWithType:...]. */
  appKitSubtype: 83,
  appKitSubtypeCopy: 99,
  windowUnderPointer: 91,
  windowThatCanHandle: 92,
} as const;
const MOUSE_TYPE = {
  left: { move: 5, down: 1, up: 2, drag: 6 },
  right: { move: 5, down: 3, up: 4, drag: 7 },
} as const;
const UTF8 = 0x0800_0100;
/** kCGEventSourceStateHIDSystemState: hardware input only, never events posted to a process. */
const HID_SYSTEM_STATE = 1;
const CLOCK_UPTIME_RAW = 8;
/** Left, right and other mouse-down event types. */
const MOUSE_DOWN_TYPES = [1, 3, 25] as const;
/** kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements */
const ON_SCREEN_NO_DESKTOP = 1 | 16;
/** kCGWindowListOptionAll */
const ALL_WINDOWS = 0;
/** kCGWindowListOptionIncludingWindow, and kCGWindowImageBoundsIgnoreFraming: no shadow. */
const ONE_WINDOW = 8;
const WITHOUT_SHADOW = 1;
/** kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little, the window server's layout. */
const BGRA = 2 | (2 << 12);
/** kCGInterpolationMedium: crisp UI downscaling with fast encode and compact PNG output. */
const MEDIUM_INTERPOLATION = 2;
/** _SLPSSetFrontProcessWithOptions modes: as if the user chose the app, and leave hidden apps hidden. */
const CPS_CAUSED_BY_USER = 0x200;
const CPS_DONT_UNHIDE = 0x800;
const CF_NUMBER_FLOAT64 = 13;
const AX_VALUE_CGPOINT = 1;
const AX_VALUE_CGSIZE = 2;
// Keep process-wide default high enough that concurrent xa11y tree walks on busy apps don't
// spuriously fail; macNative's own cached app handles use a tighter per-handle timeout.
const AX_SYSTEM_MESSAGING_TIMEOUT_SECONDS = 2.0;
const AX_APP_MESSAGING_TIMEOUT_SECONDS = 1.0;
const AX_ERROR_CANNOT_COMPLETE = -25204;
const AX_ERROR_ACTION_UNSUPPORTED = -25206;
const MAX_APP_CACHE_ENTRIES = 32;
const STRING_SCRATCH_BYTES = 4096;
const CG_RECT_NULL: Rect = { x: Infinity, y: Infinity, width: 0, height: 0 };

const INTERNED_ACTIONS = [
  "AXPress",
  "AXShowMenu",
  "AXConfirm",
  "AXCancel",
  "AXRaise",
  "AXIncrement",
  "AXDecrement",
  "AXPick",
  "AXOpen",
  "AXScrollUpByPage",
  "AXScrollDownByPage",
  "AXScrollLeftByPage",
  "AXScrollRightByPage",
] as const;

let cachedInstance: ReturnType<typeof createMacNative> | undefined;

function createMacNative() {
  const koffi = requireNative("koffi") as typeof Koffi;

  const cf = koffi.load(LIBRARIES.cf);
  const cg = koffi.load(LIBRARIES.cg);
  const ax = koffi.load(LIBRARIES.ax);
  const c = koffi.load(LIBRARIES.c);
  const sl = koffi.load(LIBRARIES.sl);
  const io = koffi.load(LIBRARIES.io);
  const hi = koffi.load(LIBRARIES.hi);

  // Anonymous structs avoid duplicate type-name errors across reloads.
  const CGPointType = koffi.struct({ x: "double", y: "double" });
  const CGRectType = koffi.struct({
    x: "double",
    y: "double",
    width: "double",
    height: "double",
  });
  const VoidPtrInArray = koffi.pointer("void *");
  const OutVoidPtr = koffi.out(koffi.pointer("void *"));

  // CoreFoundation bindings
  const CFStringCreateWithCString = cf.func("CFStringCreateWithCString", "void *", [
    "void *",
    "str",
    "uint32_t",
  ]) as (alloc: null, value: string, encoding: number) => CfRef | null;
  const CFStringGetCStringPtr = cf.func("CFStringGetCStringPtr", "str", ["void *", "uint32_t"]) as (
    ref: CfRef,
    encoding: number,
  ) => string | null;
  const CFStringGetCString = cf.func("CFStringGetCString", "bool", [
    "void *",
    "uint8_t *",
    "int64_t",
    "uint32_t",
  ]) as (ref: CfRef, buffer: Uint8Array, bufferSize: number, encoding: number) => boolean;
  const CFStringGetLength = cf.func("CFStringGetLength", "int64_t", ["void *"]) as (
    ref: CfRef,
  ) => number | bigint;
  const CFStringGetMaximumSizeForEncoding = cf.func(
    "CFStringGetMaximumSizeForEncoding",
    "int64_t",
    ["int64_t", "uint32_t"],
  ) as (length: number, encoding: number) => number | bigint;
  const CFGetTypeID = cf.func("CFGetTypeID", "uint64_t", ["void *"]) as (
    ref: CfRef,
  ) => number | bigint;
  const CFStringGetTypeID = cf.func("CFStringGetTypeID", "uint64_t", []) as () => number | bigint;
  const CFNumberGetTypeID = cf.func("CFNumberGetTypeID", "uint64_t", []) as () => number | bigint;
  const CFArrayGetTypeID = cf.func("CFArrayGetTypeID", "uint64_t", []) as () => number | bigint;
  const CFBooleanGetTypeID = cf.func("CFBooleanGetTypeID", "uint64_t", []) as () => number | bigint;
  const CFDictionaryGetTypeID = cf.func("CFDictionaryGetTypeID", "uint64_t", []) as () =>
    | number
    | bigint;
  const CFNumberGetValue = cf.func("CFNumberGetValue", "bool", [
    "void *",
    "int64_t",
    "double *",
  ]) as (ref: CfRef, numberType: number, out: Float64Array) => boolean;
  const CFNumberCreate = cf.func("CFNumberCreate", "void *", [
    "void *",
    "int64_t",
    "const double *",
  ]) as (alloc: null, numberType: number, valuePtr: Float64Array) => CfRef | null;
  const CFBooleanGetValue = cf.func("CFBooleanGetValue", "bool", ["void *"]) as (
    ref: CfRef,
  ) => boolean;
  const CFArrayGetCount = cf.func("CFArrayGetCount", "int64_t", ["void *"]) as (
    ref: CfRef,
  ) => number | bigint;
  const CFArrayGetValueAtIndex = cf.func("CFArrayGetValueAtIndex", "void *", [
    "void *",
    "int64_t",
  ]) as (ref: CfRef, index: number) => CfRef | null;
  const CFArrayCreate = cf.func("CFArrayCreate", "void *", [
    "void *",
    VoidPtrInArray,
    "int64_t",
    "void *",
  ]) as (
    alloc: null,
    values: readonly CfRef[],
    numValues: number,
    callBacks: CfRef,
  ) => CfRef | null;
  const CFDictionaryCreate = cf.func("CFDictionaryCreate", "void *", [
    "void *",
    VoidPtrInArray,
    VoidPtrInArray,
    "int64_t",
    "void *",
    "void *",
  ]) as (
    alloc: null,
    keys: readonly CfRef[],
    values: readonly CfRef[],
    numValues: number,
    keyCallBacks: CfRef,
    valueCallBacks: CfRef,
  ) => CfRef | null;
  const CFDictionaryGetValue = cf.func("CFDictionaryGetValue", "void *", ["void *", "void *"]) as (
    dict: CfRef,
    key: CfRef,
  ) => CfRef | null;
  const CFEqual = cf.func("CFEqual", "bool", ["void *", "void *"]) as (
    a: CfRef,
    b: CfRef,
  ) => boolean;
  const CFRetain = cf.func("CFRetain", "void *", ["void *"]) as (ref: CfRef) => CfRef;
  const CFRelease = cf.func("CFRelease", "void", ["void *"]) as (ref: CfRef) => void;
  const CFDataCreateMutable = cf.func("CFDataCreateMutable", "void *", ["void *", "int64_t"]) as (
    alloc: null,
    capacity: number,
  ) => CfRef | null;
  const CFDataGetLength = cf.func("CFDataGetLength", "int64_t", ["void *"]) as (
    data: CfRef,
  ) => number | bigint;
  const CFDataGetBytePtr = cf.func("CFDataGetBytePtr", "void *", ["void *"]) as (
    data: CfRef,
  ) => CfRef | null;

  const kCFBooleanTrue = koffi.decode(cf.symbol("kCFBooleanTrue"), "void *") as CfRef;
  const kCFBooleanFalse = koffi.decode(cf.symbol("kCFBooleanFalse"), "void *") as CfRef;
  const kCFTypeArrayCallBacks = cf.symbol("kCFTypeArrayCallBacks") as CfRef;
  const kCFTypeDictionaryKeyCallBacks = cf.symbol("kCFTypeDictionaryKeyCallBacks") as CfRef;
  const kCFTypeDictionaryValueCallBacks = cf.symbol("kCFTypeDictionaryValueCallBacks") as CfRef;
  const kCGImageDestinationLossyCompressionQuality = koffi.decode(
    io.symbol("kCGImageDestinationLossyCompressionQuality"),
    "void *",
  ) as CfRef;

  // CoreGraphics bindings
  const CGMainDisplayID = cg.func("CGMainDisplayID", "uint32_t", []) as () => number;
  const CGDisplayBounds = cg.func("CGDisplayBounds", CGRectType, ["uint32_t"]) as (
    display: number,
  ) => Rect;
  const CGGetDisplaysWithRect = cg.func("CGGetDisplaysWithRect", "int32_t", [
    CGRectType,
    "uint32_t",
    "uint32_t *",
    "uint32_t *",
  ]) as (
    rect: Rect,
    maxDisplays: number,
    displays: Uint32Array,
    matchingDisplayCount: Uint32Array,
  ) => number;
  const CGWindowListCopyWindowInfo = cg.func("CGWindowListCopyWindowInfo", "void *", [
    "uint32_t",
    "uint32_t",
  ]) as (option: number, relativeToWindow: number) => CfRef | null;
  const CGRectMakeWithDictionaryRepresentation = cg.func(
    "CGRectMakeWithDictionaryRepresentation",
    "bool",
    ["void *", "double *"],
  ) as (dict: CfRef, outRect: Float64Array) => boolean;
  const CGWindowListCreateImage = cg.func("CGWindowListCreateImage", "void *", [
    CGRectType,
    "uint32_t",
    "uint32_t",
    "uint32_t",
  ]) as Koffi.KoffiFunc<
    (screenBounds: Rect, listOption: number, windowId: number, imageOption: number) => CfRef | null
  >;
  const CFDataCreate = cf.func("CFDataCreate", "void *", ["void *", "void *", "long"]) as (
    allocator: null,
    bytes: Buffer,
    length: number,
  ) => CfRef | null;
  const CGDataProviderCreateWithCFData = cg.func("CGDataProviderCreateWithCFData", "void *", [
    "void *",
  ]) as (data: CfRef) => CfRef | null;
  const CGImageCreateWithPNGDataProvider = cg.func("CGImageCreateWithPNGDataProvider", "void *", [
    "void *",
    "void *",
    "bool",
    "int32",
  ]) as (source: CfRef, decode: null, interpolate: boolean, intent: number) => CfRef | null;
  const CGImageGetWidth = cg.func("CGImageGetWidth", "size_t", ["void *"]) as (
    image: CfRef,
  ) => number | bigint;
  const CGImageGetHeight = cg.func("CGImageGetHeight", "size_t", ["void *"]) as (
    image: CfRef,
  ) => number | bigint;
  const CGColorSpaceCreateDeviceRGB = cg.func(
    "CGColorSpaceCreateDeviceRGB",
    "void *",
    [],
  ) as () => CfRef | null;
  const CGImageGetColorSpace = cg.func("CGImageGetColorSpace", "void *", ["void *"]) as (
    image: CfRef,
  ) => CfRef | null;
  const CGBitmapContextCreate = cg.func("CGBitmapContextCreate", "void *", [
    "void *",
    "size_t",
    "size_t",
    "size_t",
    "size_t",
    "void *",
    "uint32_t",
  ]) as (
    data: Buffer | null,
    width: number,
    height: number,
    bitsPerComponent: number,
    bytesPerRow: number,
    colorSpace: CfRef,
    bitmapInfo: number,
  ) => CfRef | null;
  const CGContextSetInterpolationQuality = cg.func("CGContextSetInterpolationQuality", "void", [
    "void *",
    "int32_t",
  ]) as (context: CfRef, quality: number) => void;
  const CGContextDrawImage = cg.func("CGContextDrawImage", "void", [
    "void *",
    CGRectType,
    "void *",
  ]) as Koffi.KoffiFunc<(context: CfRef, rect: Rect, image: CfRef) => void>;
  const CGBitmapContextCreateImage = cg.func("CGBitmapContextCreateImage", "void *", [
    "void *",
  ]) as (context: CfRef) => CfRef | null;
  const CGSessionCopyCurrentDictionary = cg.func(
    "CGSessionCopyCurrentDictionary",
    "void *",
    [],
  ) as () => CfRef | null;
  const CGPreflightScreenCaptureAccess = cg.func(
    "CGPreflightScreenCaptureAccess",
    "bool",
    [],
  ) as () => boolean;
  const CGEventCreate = cg.func("CGEventCreate", "void *", ["void *"]) as (
    source: null,
  ) => CfRef | null;
  const CGEventSetType = cg.func("CGEventSetType", "void", ["void *", "uint32_t"]) as (
    event: CfRef,
    type: number,
  ) => void;
  const CGEventSetFlags = cg.func("CGEventSetFlags", "void", ["void *", "uint64_t"]) as (
    event: CfRef,
    flags: number,
  ) => void;
  const CGEventSetTimestamp = cg.func("CGEventSetTimestamp", "void", ["void *", "uint64_t"]) as (
    event: CfRef,
    timestamp: number | bigint,
  ) => void;
  const CGEventSetIntegerValueField = cg.func("CGEventSetIntegerValueField", "void", [
    "void *",
    "uint32_t",
    "int64_t",
  ]) as (event: CfRef, field: number, value: number) => void;
  const CGEventSetLocation = cg.func("CGEventSetLocation", "void", ["void *", CGPointType]) as (
    event: CfRef,
    location: Point,
  ) => void;
  const CGEventGetLocation = cg.func("CGEventGetLocation", CGPointType, ["void *"]) as (
    event: CfRef,
  ) => { x: number; y: number };
  const CGEventCreateMouseEvent = cg.func("CGEventCreateMouseEvent", "void *", [
    "void *",
    "uint32_t",
    CGPointType,
    "uint32_t",
  ]) as (
    source: null,
    mouseType: number,
    mouseCursorPosition: Point,
    mouseButton: number,
  ) => CfRef | null;
  const CGEventCreateScrollWheelEvent2 = cg.func("CGEventCreateScrollWheelEvent2", "void *", [
    "void *",
    "uint32_t",
    "uint32_t",
    "int32_t",
    "int32_t",
    "int32_t",
  ]) as (
    source: null,
    units: number,
    wheelCount: number,
    wheel1: number,
    wheel2: number,
    wheel3: number,
  ) => CfRef | null;
  const CGEventCreateKeyboardEvent = cg.func("CGEventCreateKeyboardEvent", "void *", [
    "void *",
    "uint16_t",
    "bool",
  ]) as (source: null, virtualKey: number, keyDown: boolean) => CfRef | null;
  const CGEventKeyboardSetUnicodeString = cg.func("CGEventKeyboardSetUnicodeString", "void", [
    "void *",
    "size_t",
    "const uint8_t *",
  ]) as (event: CfRef, stringLength: number, unicodeString: Uint8Array) => void;
  const CGEventPostToPid = cg.func("CGEventPostToPid", "void", ["int32_t", "void *"]) as (
    pid: number,
    event: CfRef,
  ) => void;
  const CGEventPost = cg.func("CGEventPost", "void", ["uint32_t", "void *"]) as (
    tap: number,
    event: CfRef,
  ) => void;
  const CGEventSourceSecondsSinceLastEventType = cg.func(
    "CGEventSourceSecondsSinceLastEventType",
    "double",
    ["int32_t", "uint32_t"],
  ) as (stateId: number, eventType: number) => number;
  const CGEventSourceCounterForEventType = cg.func("CGEventSourceCounterForEventType", "uint32_t", [
    "int32_t",
    "uint32_t",
  ]) as (stateId: number, eventType: number) => number;
  const CGEventSourceKeyState = cg.func("CGEventSourceKeyState", "bool", [
    "int32_t",
    "uint16_t",
  ]) as (stateId: number, keyCode: number) => boolean;

  // ApplicationServices (AXUIElement) bindings
  const AXIsProcessTrusted = ax.func("AXIsProcessTrusted", "bool", []) as () => boolean;
  const AXUIElementCreateSystemWide = ax.func(
    "AXUIElementCreateSystemWide",
    "void *",
    [],
  ) as () => CfRef;
  const AXUIElementCreateApplication = ax.func("AXUIElementCreateApplication", "void *", [
    "int32_t",
  ]) as (pid: number) => CfRef | null;
  const AXUIElementSetMessagingTimeout = ax.func("AXUIElementSetMessagingTimeout", "int32_t", [
    "void *",
    "float",
  ]) as (element: CfRef, timeoutInSeconds: number) => number;
  const AXUIElementCopyAttributeValue = ax.func("AXUIElementCopyAttributeValue", "int32_t", [
    "void *",
    "void *",
    OutVoidPtr,
  ]) as (element: CfRef, attribute: CfRef, out: [CfRef | null]) => number;
  const AXUIElementCopyMultipleAttributeValues = ax.func(
    "AXUIElementCopyMultipleAttributeValues",
    "int32_t",
    ["void *", "void *", "uint32_t", OutVoidPtr],
  ) as (element: CfRef, attributes: CfRef, options: number, out: [CfRef | null]) => number;
  const AXUIElementSetAttributeValue = ax.func("AXUIElementSetAttributeValue", "int32_t", [
    "void *",
    "void *",
    "void *",
  ]) as (element: CfRef, attribute: CfRef, value: CfRef) => number;
  const AXUIElementIsAttributeSettable = ax.func("AXUIElementIsAttributeSettable", "int32_t", [
    "void *",
    "void *",
    "uint8_t *",
  ]) as (element: CfRef, attribute: CfRef, out: Uint8Array) => number;
  // Private, and the only link from an accessibility window to its window-server number.
  const _AXUIElementGetWindow = ax.func("_AXUIElementGetWindow", "int32_t", [
    "void *",
    "uint32_t *",
  ]) as (element: CfRef, windowId: Uint32Array) => number;
  const AXUIElementGetTypeID = ax.func("AXUIElementGetTypeID", "uint64_t", []) as () =>
    | number
    | bigint;
  const AXUIElementCopyActionNames = ax.func("AXUIElementCopyActionNames", "int32_t", [
    "void *",
    OutVoidPtr,
  ]) as (element: CfRef, out: [CfRef | null]) => number;
  const AXUIElementPerformAction = ax.func("AXUIElementPerformAction", "int32_t", [
    "void *",
    "void *",
  ]) as (element: CfRef, action: CfRef) => number;
  const AXUIElementCopyElementAtPosition = ax.func("AXUIElementCopyElementAtPosition", "int32_t", [
    "void *",
    "float",
    "float",
    OutVoidPtr,
  ]) as (application: CfRef, x: number, y: number, out: [CfRef | null]) => number;
  const AXUIElementGetPid = ax.func("AXUIElementGetPid", "int32_t", ["void *", "int32_t *"]) as (
    element: CfRef,
    pidOut: Int32Array,
  ) => number;
  const AXValueGetTypeID = ax.func("AXValueGetTypeID", "uint64_t", []) as () => number | bigint;
  const AXValueCreate = ax.func("AXValueCreate", "void *", ["uint32_t", "const double *"]) as (
    valueType: number,
    valuePtr: Float64Array,
  ) => CfRef | null;
  const AXValueGetValue = ax.func("AXValueGetValue", "bool", [
    "void *",
    "uint32_t",
    "double *",
  ]) as (value: CfRef, valueType: number, out: Float64Array) => boolean;

  // SkyLight bindings
  const SLSMainConnectionID = sl.func("SLSMainConnectionID", "int32_t", []) as () => number;
  const _SLPSGetFrontProcess = sl.func("_SLPSGetFrontProcess", "int32_t", ["uint64_t *"]) as (
    psnOut: BigUint64Array,
  ) => number;
  const SLSGetConnectionIDForPSN = sl.func("SLSGetConnectionIDForPSN", "int32_t", [
    "int32_t",
    "const uint64_t *",
    "int32_t *",
  ]) as (cid: number, psn: BigUint64Array, outCid: Int32Array) => number;
  const SLSConnectionGetPID = sl.func("SLSConnectionGetPID", "int32_t", [
    "int32_t",
    "int32_t *",
  ]) as (cid: number, outPid: Int32Array) => number;
  const _SLPSSetFrontProcessWithOptions = sl.func("_SLPSSetFrontProcessWithOptions", "int32_t", [
    "const uint64_t *",
    "uint32_t",
    "uint32_t",
  ]) as (psn: BigUint64Array, windowId: number, mode: number) => number;
  const SLEventSetWindowLocation = sl.func("SLEventSetWindowLocation", "void", [
    "void *",
    CGPointType,
  ]) as (event: CfRef, location: Point) => void;

  // ImageIO bindings
  const CGImageDestinationCreateWithData = io.func("CGImageDestinationCreateWithData", "void *", [
    "void *",
    "void *",
    "size_t",
    "void *",
  ]) as (data: CfRef, type: CfRef, count: number, options: null) => CfRef | null;
  const CGImageDestinationAddImage = io.func("CGImageDestinationAddImage", "void", [
    "void *",
    "void *",
    "void *",
  ]) as (destination: CfRef, image: CfRef, properties: CfRef | null) => void;
  const CGImageDestinationFinalize = io.func("CGImageDestinationFinalize", "bool", [
    "void *",
  ]) as Koffi.KoffiFunc<(destination: CfRef) => boolean>;

  // Keyboard layout (HIToolbox) bindings
  const TISCopyCurrentASCIICapableKeyboardLayoutInputSource = hi.func(
    "TISCopyCurrentASCIICapableKeyboardLayoutInputSource",
    "void *",
    [],
  ) as () => CfRef | null;
  const TISGetInputSourceProperty = hi.func("TISGetInputSourceProperty", "void *", [
    "void *",
    "void *",
  ]) as (source: CfRef, key: CfRef) => CfRef | null;
  const LMGetKbdType = hi.func("LMGetKbdType", "uint8_t", []) as () => number;
  const UCKeyTranslate = hi.func("UCKeyTranslate", "int32_t", [
    "void *",
    "uint16_t",
    "uint16_t",
    "uint32_t",
    "uint32_t",
    "uint32_t",
    "uint32_t *",
    "uint64_t",
    "uint64_t *",
    "uint16_t *",
  ]) as (
    layout: CfRef,
    keyCode: number,
    action: number,
    modifiers: number,
    keyboardType: number,
    options: number,
    deadKeys: Uint32Array,
    maxLength: number,
    length: BigUint64Array,
    out: Uint16Array,
  ) => number;
  const kTISPropertyUnicodeKeyLayoutData = koffi.decode(
    hi.symbol("kTISPropertyUnicodeKeyLayoutData"),
    "void *",
  ) as CfRef;

  // libSystem bindings
  const clock_gettime_nsec_np = c.func("clock_gettime_nsec_np", "uint64_t", ["uint32_t"]) as (
    clockId: number,
  ) => number | bigint;

  const release = (ref: CfRef | null | undefined) => {
    if (ref) CFRelease(ref);
  };

  // Safety-net finalizer for MenuItem closures.
  const cfFinalizer = new FinalizationRegistry<CfRef>((held) => {
    release(held);
  });

  // Process-wide AX system-wide element with a bounded timeout (tighter than Apple's 6s default
  // while leaving headroom for concurrent xa11y walks on busy Electron/Chromium apps).
  const systemWide = AXUIElementCreateSystemWide();
  AXUIElementSetMessagingTimeout(systemWide, AX_SYSTEM_MESSAGING_TIMEOUT_SECONDS);

  // Cached CoreFoundation TypeIDs
  const TYPE = {
    string: CFStringGetTypeID(),
    number: CFNumberGetTypeID(),
    array: CFArrayGetTypeID(),
    boolean: CFBooleanGetTypeID(),
    dictionary: CFDictionaryGetTypeID(),
    axValue: AXValueGetTypeID(),
    element: AXUIElementGetTypeID(),
  } as const;

  // Interned constant CFStrings (bounded strictly to known static keys/names).
  const internedStrings = new Map<string, CfRef>();
  const cfString = (value: string): CfRef => {
    let ref = internedStrings.get(value);
    if (ref === undefined) {
      const created = CFStringCreateWithCString(null, value, UTF8);
      if (!created) throw new Error(`Failed to create CFString for ${value}`);
      internedStrings.set(value, created);
      ref = created;
    }
    return ref;
  };
  for (const action of INTERNED_ACTIONS) cfString(action);

  const kCGWindowOwnerPID = cfString("kCGWindowOwnerPID");
  const kCGWindowOwnerName = cfString("kCGWindowOwnerName");
  const kCGWindowName = cfString("kCGWindowName");
  const kCGWindowNumber = cfString("kCGWindowNumber");
  const kCGWindowBounds = cfString("kCGWindowBounds");
  const kCGWindowLayer = cfString("kCGWindowLayer");
  const kScreenIsLocked = cfString("CGSSessionScreenIsLocked");
  const kPublicPng = cfString("public.png");
  const kPublicJpeg = cfString("public.jpeg");
  const kAXChildren = cfString("AXChildren");
  const kAXParent = cfString("AXParent");
  const kAXRole = cfString("AXRole");
  const kAXSubrole = cfString("AXSubrole");
  const kAXTitle = cfString("AXTitle");
  const kAXValue = cfString("AXValue");
  const kAXEnabled = cfString("AXEnabled");
  const kAXPosition = cfString("AXPosition");
  const kAXSize = cfString("AXSize");
  const kAXSelectedText = cfString("AXSelectedText");
  const kAXFocusedUIElement = cfString("AXFocusedUIElement");
  const kAXFocusedWindow = cfString("AXFocusedWindow");
  const kAXMainWindow = cfString("AXMainWindow");
  const kAXFrontmost = cfString("AXFrontmost");
  const kAXEnhancedUserInterface = cfString("AXEnhancedUserInterface");
  const kAXManualAccessibility = cfString("AXManualAccessibility");
  const kAXMenuBar = cfString("AXMenuBar");
  const kAXMenuItemCmdChar = cfString("AXMenuItemCmdChar");
  const kAXMenuItemCmdModifiers = cfString("AXMenuItemCmdModifiers");
  const kAXMenuItemCmdVirtualKey = cfString("AXMenuItemCmdVirtualKey");
  const kAXWindow = cfString("AXWindow");
  const kAXPress = cfString("AXPress");

  const createAttrArray = (attrs: readonly CfRef[]): CfRef => {
    const arr = CFArrayCreate(null, attrs, attrs.length, kCFTypeArrayCallBacks);
    if (!arr) throw new Error("Failed to create CFArray for AX attributes");
    return arr;
  };

  const FOCUSED_TEXT_ATTRS = createAttrArray([kAXValue, kAXSelectedText]);
  const MENU_ITEM_ATTRS = createAttrArray([
    kAXTitle,
    kAXEnabled,
    kAXMenuItemCmdChar,
    kAXMenuItemCmdModifiers,
    kAXMenuItemCmdVirtualKey,
  ]);
  const WINDOW_BOUNDS_ATTRS = createAttrArray([kAXPosition, kAXSize]);

  // Pre-allocated synchronous scratch buffers (never held across `await`).
  const outPtr: [CfRef | null] = [null];
  const takeOutPtr = (): CfRef | null => {
    const ref = outPtr[0];
    outPtr[0] = null;
    return ref;
  };
  const numScratch = new Float64Array(1);
  const rectScratch = new Float64Array(4);
  const pointScratch = new Float64Array(2);
  const sizeScratch = new Float64Array(2);
  const stringScratch = Buffer.allocUnsafe(STRING_SCRATCH_BYTES);
  const psnScratch = new BigUint64Array(1);
  const connectionScratch = new Int32Array(1);
  const pidScratch = new Int32Array(1);
  const displayIdScratch = new Uint32Array(1);
  const displayCountScratch = new Uint32Array(1);
  const qualityScratch = new Float64Array(1);

  // Bounded LRU cache of AXUIElementRef per PID (evicted entries are CFReleased).
  const appCache = new Map<number, CfRef>();
  const application = (pid: number): CfRef | null => {
    const cached = appCache.get(pid);
    if (cached !== undefined) {
      appCache.delete(pid);
      appCache.set(pid, cached);
      return cached;
    }
    const created = AXUIElementCreateApplication(pid);
    if (!created) return null;
    AXUIElementSetMessagingTimeout(created, AX_APP_MESSAGING_TIMEOUT_SECONDS);
    if (appCache.size >= MAX_APP_CACHE_ENTRIES) {
      const oldestKey = appCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestRef = appCache.get(oldestKey);
        appCache.delete(oldestKey);
        release(oldestRef);
      }
    }
    appCache.set(pid, created);
    return created;
  };

  const typeId = (ref: CfRef | null): number | bigint => (ref ? CFGetTypeID(ref) : -1);
  const isArray = (ref: CfRef | null): ref is CfRef => ref !== null && typeId(ref) === TYPE.array;

  const toNumber = (ref: CfRef | null): number | null => {
    if (!ref || typeId(ref) !== TYPE.number) return null;
    return CFNumberGetValue(ref, CF_NUMBER_FLOAT64, numScratch) ? numScratch[0]! : null;
  };

  const toBoolean = (ref: CfRef | null): boolean | null =>
    ref && typeId(ref) === TYPE.boolean ? CFBooleanGetValue(ref) : null;

  const toString = (ref: CfRef | null): string | null => {
    if (!ref || typeId(ref) !== TYPE.string) return null;
    const fast = CFStringGetCStringPtr(ref, UTF8);
    if (fast !== null) return fast;
    if (CFStringGetCString(ref, stringScratch, stringScratch.length, UTF8)) {
      const nul = stringScratch.indexOf(0);
      return nul >= 0 ? stringScratch.toString("utf8", 0, nul) : null;
    }
    const length = Number(CFStringGetLength(ref));
    const maxSize = Number(CFStringGetMaximumSizeForEncoding(length, UTF8)) + 1;
    if (maxSize <= 1) return null;
    const buffer = Buffer.allocUnsafe(maxSize);
    if (!CFStringGetCString(ref, buffer, maxSize, UTF8)) return null;
    const nul = buffer.indexOf(0);
    return nul >= 0 ? buffer.toString("utf8", 0, nul) : null;
  };

  /** Copies an owned AX attribute ref; caller MUST CFRelease non-null return value. */
  const copyAttribute = (element: CfRef, attr: CfRef): CfRef | null => {
    outPtr[0] = null;
    const error = AXUIElementCopyAttributeValue(element, attr, outPtr);
    const ref = takeOutPtr();
    if (error === 0) return ref;
    release(ref);
    return null;
  };

  /** Copies an owned CFArrayRef of AX attribute values; caller MUST CFRelease non-null return value. */
  const copyMultipleAttributes = (element: CfRef, attrs: CfRef): CfRef | null => {
    outPtr[0] = null;
    const error = AXUIElementCopyMultipleAttributeValues(element, attrs, 0, outPtr);
    const ref = takeOutPtr();
    if (error === 0 && isArray(ref)) return ref;
    release(ref);
    return null;
  };

  const readBooleanAttribute = (element: CfRef, attr: CfRef): boolean | null => {
    const ref = copyAttribute(element, attr);
    if (!ref) return null;
    try {
      return toBoolean(ref);
    } finally {
      release(ref);
    }
  };

  const readStringAttribute = (element: CfRef, attr: CfRef): string | null => {
    const ref = copyAttribute(element, attr);
    if (!ref) return null;
    try {
      return toString(ref);
    } finally {
      release(ref);
    }
  };

  const actionNames = (element: CfRef): string[] => {
    outPtr[0] = null;
    const error = AXUIElementCopyActionNames(element, outPtr);
    const arr = takeOutPtr();
    if (error !== 0 || !arr) {
      release(arr);
      return [];
    }
    try {
      if (!isArray(arr)) return [];
      const count = Number(CFArrayGetCount(arr));
      const names: string[] = [];
      for (let i = 0; i < count; i++) {
        const name = toString(CFArrayGetValueAtIndex(arr, i));
        if (name !== null) names.push(name);
      }
      return names;
    } finally {
      release(arr);
    }
  };

  // Event timestamps are nanoseconds of uptime; mach_absolute_time ticks are 125/3 ns on Apple silicon.
  const timestamp = (event: CfRef) => {
    CGEventSetTimestamp(event, clock_gettime_nsec_np(CLOCK_UPTIME_RAW));
  };

  /** Makes a posted pointer event land in `window` at `point` as if routed there. */
  const address = (event: CfRef, window: PointerWindow, point: Point) => {
    CGEventSetIntegerValueField(event, FIELD.windowNumber, window.id);
    CGEventSetIntegerValueField(event, FIELD.windowUnderPointer, window.id);
    CGEventSetIntegerValueField(event, FIELD.windowThatCanHandle, window.id);
    CGEventSetIntegerValueField(event, FIELD.sourcePid, NodeProcess.pid);
    SLEventSetWindowLocation(event, {
      x: point.x - window.bounds.x,
      y: point.y - window.bounds.y,
    });
    timestamp(event);
  };

  const postMouse = (
    pid: number,
    window: PointerWindow,
    point: Point,
    transition: {
      kind: "move" | "down" | "up" | "drag";
      button: "left" | "right";
      clickState: number;
    },
  ) => {
    const event = CGEventCreateMouseEvent(
      null,
      MOUSE_TYPE[transition.button][transition.kind],
      { x: point.x, y: point.y },
      transition.button === "left" ? 0 : 1,
    );
    if (!event) return;
    try {
      if (transition.clickState) {
        CGEventSetIntegerValueField(event, FIELD.clickState, transition.clickState);
      }
      address(event, window, point);
      CGEventPostToPid(pid, event);
    } finally {
      release(event);
    }
  };

  let layoutKeys: ReadonlyMap<string, number> | undefined;
  const readLayoutKeys = (): ReadonlyMap<string, number> => {
    const keys = new Map<string, number>();
    const source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource();
    if (!source) return keys;
    try {
      const data = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
      const layout = data ? CFDataGetBytePtr(data) : null;
      if (!layout) return keys;
      const keyboard = LMGetKbdType();
      const length = new BigUint64Array(1);
      const units = new Uint16Array(4);
      // Virtual keys 0-50 are the typing keys; the first key for a character wins.
      for (let keyCode = 0; keyCode <= 50; keyCode++) {
        // kUCKeyActionDown, no modifiers, kUCKeyTranslateNoDeadKeysMask.
        const error = UCKeyTranslate(
          layout,
          keyCode,
          0,
          0,
          keyboard,
          1,
          new Uint32Array(1),
          units.length,
          length,
          units,
        );
        if (error !== 0 || length[0] !== 1n) continue;
        const produced = String.fromCharCode(units[0]!);
        if (!keys.has(produced)) keys.set(produced, keyCode);
      }
      return keys;
    } finally {
      release(source);
    }
  };

  const createMenuItem = (borrowedElement: CfRef): MenuItem => {
    // Retain independently of the parent AXChildren CFArray so closures stay valid after CFRelease.
    const retained = CFRetain(borrowedElement);
    const holder = { ref: retained };
    cfFinalizer.register(holder, retained);

    let title: string | null = null;
    let enabled = false;
    let shortcut: MenuItem["shortcut"] = null;
    const values = copyMultipleAttributes(retained, MENU_ITEM_ATTRS);
    if (values) {
      try {
        const count = Number(CFArrayGetCount(values));
        if (count >= 4) {
          title = toString(CFArrayGetValueAtIndex(values, 0));
          enabled = toBoolean(CFArrayGetValueAtIndex(values, 1)) === true;
          const character = toString(CFArrayGetValueAtIndex(values, 2));
          // Keys without a character, such as Escape, are listed by virtual key code alone.
          const keyCode = count >= 5 ? toNumber(CFArrayGetValueAtIndex(values, 4)) : null;
          if (character || keyCode !== null) {
            shortcut = {
              character: character ? character.toLowerCase() : null,
              ...(keyCode !== null ? { keyCode } : {}),
              mask: toNumber(CFArrayGetValueAtIndex(values, 3)) ?? 0,
            };
          }
        }
      } finally {
        release(values);
      }
    }

    return {
      title,
      enabled,
      shortcut,
      press: () => AXUIElementPerformAction(holder.ref, kAXPress) === 0,
      // Menu bar items and menu items hold their items inside one AXMenu child.
      children: () => {
        const childrenArr = copyAttribute(holder.ref, kAXChildren);
        if (!childrenArr) return [];
        try {
          if (!isArray(childrenArr)) return [];
          const count = Number(CFArrayGetCount(childrenArr));
          const items: MenuItem[] = [];
          for (let i = 0; i < count; i++) {
            const child = CFArrayGetValueAtIndex(childrenArr, i);
            if (!child) continue;
            if (readStringAttribute(child, kAXRole) === "AXMenu") {
              const subArr = copyAttribute(child, kAXChildren);
              if (subArr) {
                try {
                  if (isArray(subArr)) {
                    const subCount = Number(CFArrayGetCount(subArr));
                    for (let j = 0; j < subCount; j++) {
                      const subChild = CFArrayGetValueAtIndex(subArr, j);
                      if (subChild) items.push(createMenuItem(subChild));
                    }
                  }
                } finally {
                  release(subArr);
                }
              }
            } else {
              items.push(createMenuItem(child));
            }
          }
          return items;
        } finally {
          release(childrenArr);
        }
      },
      hasSubmenu: () => {
        const childrenArr = copyAttribute(holder.ref, kAXChildren);
        if (!childrenArr) return false;
        try {
          return isArray(childrenArr) && Number(CFArrayGetCount(childrenArr)) > 0;
        } finally {
          release(childrenArr);
        }
      },
    };
  };

  let connection: number | undefined;
  // Never the Process Manager (GetProcessForPID, GetProcessPID) for this:
  // calling it registers the worker as an app that macOS can bring forward.
  const frontProcess = (): FrontProcess | undefined => {
    connection ??= SLSMainConnectionID();
    if (
      _SLPSGetFrontProcess(psnScratch) !== 0 ||
      SLSGetConnectionIDForPSN(connection, psnScratch, connectionScratch) !== 0 ||
      SLSConnectionGetPID(connectionScratch[0]!, pidScratch) !== 0
    ) {
      return undefined;
    }
    return { pid: pidScratch[0]!, psn: psnScratch[0]! };
  };

  /** Asks `pid` to become the active app. True when the request was accepted. */
  const activate = (pid: number) => {
    const app = application(pid);
    return app ? AXUIElementSetAttributeValue(app, kAXFrontmost, kCFBooleanTrue) === 0 : false;
  };

  const secondsSince = (type: number) =>
    CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, type);

  /** On-screen windows front to back from the window server, of one app or all of them. */
  const onScreenWindows = (onlyPid?: number, onlyLayer?: number): NativeWindow[] => {
    const list = CGWindowListCopyWindowInfo(ON_SCREEN_NO_DESKTOP, 0);
    // Null outside a GUI session; CFRelease(NULL) would crash the worker.
    if (!list) return [];
    try {
      if (!isArray(list)) return [];
      const count = Number(CFArrayGetCount(list));
      const windows: NativeWindow[] = [];
      for (let i = 0; i < count; i++) {
        const entry = CFArrayGetValueAtIndex(list, i);
        if (!entry) continue;
        // Check PID first to skip non-matching windows with minimal FFI work.
        const pid = toNumber(CFDictionaryGetValue(entry, kCGWindowOwnerPID));
        if (pid === null || (onlyPid !== undefined && pid !== onlyPid)) continue;
        const layer = toNumber(CFDictionaryGetValue(entry, kCGWindowLayer)) ?? 0;
        if (onlyLayer !== undefined && layer !== onlyLayer) continue;
        const id = toNumber(CFDictionaryGetValue(entry, kCGWindowNumber));
        if (id === null) continue;
        const boundsDict = CFDictionaryGetValue(entry, kCGWindowBounds);
        if (
          !boundsDict ||
          typeId(boundsDict) !== TYPE.dictionary ||
          !CGRectMakeWithDictionaryRepresentation(boundsDict, rectScratch)
        ) {
          continue;
        }
        windows.push({
          id,
          pid,
          layer,
          bounds: {
            x: rectScratch[0]!,
            y: rectScratch[1]!,
            width: rectScratch[2]!,
            height: rectScratch[3]!,
          },
        });
      }
      return windows;
    } finally {
      release(list);
    }
  };

  const scanPidsByWindowName = (listOption: number, targetName: CfRef): number[] => {
    const list = CGWindowListCopyWindowInfo(listOption, 0);
    if (!list) return [];
    try {
      if (!isArray(list)) return [];
      const count = Number(CFArrayGetCount(list));
      const layer0: number[] = [];
      const other: number[] = [];
      const seen0 = new Set<number>();
      const seenOther = new Set<number>();
      for (let i = 0; i < count; i++) {
        const entry = CFArrayGetValueAtIndex(list, i);
        if (!entry) continue;
        const owner = CFDictionaryGetValue(entry, kCGWindowOwnerName);
        if (!owner || !CFEqual(owner, targetName)) continue;
        const pid = toNumber(CFDictionaryGetValue(entry, kCGWindowOwnerPID));
        if (pid === null) continue;
        const layer = toNumber(CFDictionaryGetValue(entry, kCGWindowLayer)) ?? 0;
        if (layer === 0) {
          if (!seen0.has(pid)) {
            seen0.add(pid);
            layer0.push(pid);
          }
        } else if (!seenOther.has(pid)) {
          seenOther.add(pid);
          other.push(pid);
        }
      }
      for (const pid of other) {
        if (!seen0.has(pid)) layer0.push(pid);
      }
      return layer0;
    } finally {
      release(list);
    }
  };

  /**
   * One window's pixels, or undefined when the window server has none, such as for a window on
   * another Space. "stalled" means it did not answer within `timeoutMs`; its thread may stay
   * blocked for good. The caller releases the image.
   */
  const windowImage = async (
    windowId: number,
    timeoutMs: number,
  ): Promise<NativeImage | "stalled" | undefined> => {
    // On macOS 26 the window server can route this through ScreenCaptureKit and wait up to
    // 30 seconds; run off the JS thread so the caller can give up within `timeoutMs`.
    const capture = new Promise<CfRef | null>((resolve, reject) => {
      CGWindowListCreateImage.async(
        CG_RECT_NULL,
        ONE_WINDOW,
        windowId,
        WITHOUT_SHADOW,
        (error, result) => {
          if (error) reject(error);
          else resolve(result);
        },
      );
    });
    const timerAbort = new AbortController();
    const timer = NodeTimersPromises.setTimeout(timeoutMs, undefined, {
      ref: false,
      signal: timerAbort.signal,
    }).catch(() => undefined);
    let image: CfRef | null | undefined;
    try {
      image = await Promise.race([capture, timer]);
    } finally {
      timerAbort.abort();
    }
    if (image === undefined) {
      // An image that arrives after the caller gave up is freed, not returned.
      capture.then((late) => release(late)).catch(() => undefined);
      return "stalled";
    }
    if (!image) return undefined;
    const ref = image;
    return { ref, release: () => release(ref) };
  };

  /**
   * The regions of an image, in its unit square from the top left, that show more than one flat
   * color, each with a mark of its pixels. Looking at a small copy takes a few ms; recognizing
   * text takes 60 or more, so an empty or unchanged area is worth telling apart.
   */
  const drawnRegions = (
    image: CfRef,
    regions: readonly Rect[],
  ): { readonly region: Rect; readonly mark?: string }[] => {
    const width = INK_WIDTH;
    const height = Math.round(
      (Number(CGImageGetHeight(image)) / Math.max(1, Number(CGImageGetWidth(image)))) * width,
    );
    const space = CGImageGetColorSpace(image);
    if (!space || height < 1 || height > INK_WIDTH * 4)
      return regions.map((region) => ({ region }));
    const pixels = Buffer.alloc(width * height * 4);
    const context = CGBitmapContextCreate(pixels, width, height, 8, width * 4, space, BGRA);
    if (!context) return regions.map((region) => ({ region }));
    try {
      CGContextSetInterpolationQuality(context, MEDIUM_INTERPOLATION);
      CGContextDrawImage(context, { x: 0, y: 0, width, height }, image);
      return regions.flatMap((region) => {
        // A single word is too few pixels here to tell from nothing.
        if (region.width * region.height < SMALL_REGION) return [{ region }];
        const left = Math.max(0, Math.ceil(region.x * width));
        const top = Math.max(0, Math.ceil(region.y * height));
        const right = Math.min(width, Math.floor((region.x + region.width) * width));
        const bottom = Math.min(height, Math.floor((region.y + region.height) * height));
        // Compared with the pixel beside it, so a gradient is not ink.
        let edges = 0;
        let a = 0x811c9dc5;
        let b = 0x01000193;
        for (let y = top; y < bottom; y++)
          for (let x = left; x < right; x++) {
            const at = (y * width + x) * 4;
            const color = pixels.readUInt32LE(at);
            a = Math.imul(a ^ color, 0x01000193);
            b = Math.imul(b ^ (color + x), 0x5bd1e995);
            if (x === left || edges >= INK_EDGES) continue;
            const step =
              Math.abs(pixels[at]! - pixels[at - 4]!) +
              Math.abs(pixels[at + 1]! - pixels[at - 3]!) +
              Math.abs(pixels[at + 2]! - pixels[at - 2]!);
            if (step > INK_STEP) edges++;
          }
        return edges >= INK_EDGES ? [{ region, mark: `${a}:${b}` }] : [];
      });
    } finally {
      release(context);
    }
  };

  /** A PNG file's image, for a capture that another program wrote. */
  const imageFromPng = (png: Buffer): NativeImage | undefined => {
    const data = CFDataCreate(null, png, png.length);
    const provider = data && CGDataProviderCreateWithCFData(data);
    const ref = provider && CGImageCreateWithPNGDataProvider(provider, null, false, 0);
    release(provider);
    release(data);
    return ref ? { ref, release: () => release(ref) } : undefined;
  };

  /** Encodes an image, at most `maxSide` pixels on its long edge, in memory. */
  const encodeImage = async (
    image: CfRef,
    options: {
      readonly maxSide: number;
      readonly format?: WindowImageFormat | undefined;
      readonly quality?: number | undefined;
    },
  ): Promise<WindowImageResult | undefined> => {
    const { maxSide } = options;
    const format: WindowImageFormat = options.format === "jpeg" ? "jpeg" : "png";
    const quality = Math.min(1, Math.max(0.1, options.quality ?? 0.82));

    let shown: CfRef = image;
    let context: CfRef | null = null;
    let cfData: CfRef | null = null;
    let destination: CfRef | null = null;
    let qualityNum: CfRef | null = null;
    let encodeProps: CfRef | null = null;
    try {
      let width = Number(CGImageGetWidth(image));
      let height = Number(CGImageGetHeight(image));
      if (width < 1 || height < 1) return undefined;
      if (maxSide > 0 && Math.max(width, height) > maxSide) {
        const scale = maxSide / Math.max(width, height);
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
        const space = CGImageGetColorSpace(image);
        if (!space) return undefined;
        context = CGBitmapContextCreate(null, width, height, 8, 0, space, BGRA);
        if (!context) {
          // A grayscale picture's colors do not fit this layout.
          const rgb = CGColorSpaceCreateDeviceRGB();
          context = rgb && CGBitmapContextCreate(null, width, height, 8, 0, rgb, BGRA);
          release(rgb);
        }
        if (!context) return undefined;
        CGContextSetInterpolationQuality(context, MEDIUM_INTERPOLATION);
        // Run software raster downscale off the JS thread so AX tree walks overlap truly in parallel.
        await new Promise<void>((resolve, reject) => {
          CGContextDrawImage.async(context!, { x: 0, y: 0, width, height }, image, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
        const scaled = CGBitmapContextCreateImage(context);
        if (!scaled) return undefined;
        shown = scaled;
      }
      cfData = CFDataCreateMutable(null, 0);
      if (!cfData) return undefined;
      destination = CGImageDestinationCreateWithData(
        cfData,
        format === "jpeg" ? kPublicJpeg : kPublicPng,
        1,
        null,
      );
      if (!destination) return undefined;
      if (format === "jpeg") {
        qualityScratch[0] = quality;
        qualityNum = CFNumberCreate(null, CF_NUMBER_FLOAT64, qualityScratch);
        if (qualityNum) {
          encodeProps = CFDictionaryCreate(
            null,
            [kCGImageDestinationLossyCompressionQuality],
            [qualityNum],
            1,
            kCFTypeDictionaryKeyCallBacks,
            kCFTypeDictionaryValueCallBacks,
          );
        }
      }
      CGImageDestinationAddImage(destination, shown, encodeProps);
      // Run image encoding off the JS thread so it overlaps completely with the AX walk.
      const finalized = await new Promise<boolean>((resolve, reject) => {
        CGImageDestinationFinalize.async(destination!, (error, result) => {
          if (error) reject(error);
          else resolve(result);
        });
      });
      if (!finalized) return undefined;
      const byteLength = Number(CFDataGetLength(cfData));
      if (byteLength <= 0) return undefined;
      const bytePtr = CFDataGetBytePtr(cfData);
      if (!bytePtr) return undefined;
      // Copy into a Node-owned Buffer before releasing cfData.
      const data = Buffer.allocUnsafe(byteLength);
      data.set(new Uint8Array(koffi.view(bytePtr, byteLength)));
      return {
        data,
        mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
        width,
        height,
      };
    } finally {
      release(encodeProps);
      release(qualityNum);
      release(destination);
      release(cfData);
      if (shown !== image) release(shown);
      release(context);
    }
  };

  /** Captures and encodes one window; undefined when it has no image within `timeoutMs`. */
  const windowImageBuffer = async (
    windowId: number,
    maxSide: number,
    timeoutMs: number,
    options?: {
      readonly format?: WindowImageFormat | undefined;
      readonly quality?: number | undefined;
    },
  ): Promise<WindowImageResult | undefined> => {
    const captured = await windowImage(windowId, timeoutMs);
    if (!captured || captured === "stalled") return undefined;
    try {
      return await encodeImage(captured.ref, { ...options, maxSide });
    } finally {
      captured.release();
    }
  };

  /** Zero-disk in-memory window PNG capture. */
  const windowPngBuffer = async (
    windowId: number,
    maxSide: number,
    timeoutMs: number,
  ): Promise<
    { readonly data: Buffer; readonly width: number; readonly height: number } | undefined
  > => {
    const result = await windowImageBuffer(windowId, maxSide, timeoutMs, { format: "png" });
    return result ? { data: result.data, width: result.width, height: result.height } : undefined;
  };

  const readAxWindowBounds = (win: CfRef): Rect | null => {
    const values = copyMultipleAttributes(win, WINDOW_BOUNDS_ATTRS);
    if (!values) return null;
    try {
      if (Number(CFArrayGetCount(values)) < 2) return null;
      const posRef = CFArrayGetValueAtIndex(values, 0);
      const sizeRef = CFArrayGetValueAtIndex(values, 1);
      if (
        posRef &&
        sizeRef &&
        typeId(posRef) === TYPE.axValue &&
        typeId(sizeRef) === TYPE.axValue &&
        AXValueGetValue(posRef, AX_VALUE_CGPOINT, pointScratch) &&
        AXValueGetValue(sizeRef, AX_VALUE_CGSIZE, sizeScratch)
      ) {
        return {
          x: pointScratch[0]!,
          y: pointScratch[1]!,
          width: sizeScratch[0]!,
          height: sizeScratch[1]!,
        };
      }
      return null;
    } finally {
      release(values);
    }
  };

  /** Copies an owned AXWindow ref for `pid`'s primary window; caller MUST CFRelease it. */
  const copyPrimaryAxWindow = (pid: number): CfRef | null => {
    const app = application(pid);
    if (!app) return null;
    // A sheet can have the focus; only the window under it has a place on the screen.
    for (const attribute of [kAXFocusedWindow, kAXMainWindow]) {
      const window = copyAttribute(app, attribute);
      if (window && readStringAttribute(window, kAXRole) === "AXWindow") return window;
      release(window);
    }
    const children = copyAttribute(app, kAXChildren);
    if (!children) return null;
    try {
      if (!isArray(children)) return null;
      const count = Number(CFArrayGetCount(children));
      for (let i = 0; i < count; i++) {
        const child = CFArrayGetValueAtIndex(children, i);
        if (!child) continue;
        if (readStringAttribute(child, kAXRole) === "AXWindow") {
          return CFRetain(child);
        }
      }
      return null;
    } finally {
      release(children);
    }
  };

  const settableScratch = new Uint8Array(1);
  const windowIdScratch = new Uint32Array(1);
  const withCfString = (value: string, use: (ref: CfRef) => number): number => {
    const interned = internedStrings.get(value);
    if (interned) return use(interned);
    const created = CFStringCreateWithCString(null, value, UTF8);
    if (!created) return AX_ERROR_CANNOT_COMPLETE;
    try {
      return use(created);
    } finally {
      release(created);
    }
  };
  const axPrimitives: AxPrimitives = {
    application,
    cfString,
    attributeList: (names) => createAttrArray(names.map(cfString)),
    copyMultiple: copyMultipleAttributes,
    copyOne: (element, attribute) => {
      outPtr[0] = null;
      const error = AXUIElementCopyAttributeValue(element, attribute, outPtr);
      return { ref: takeOutPtr(), error };
    },
    actionNames,
    perform: (element, action) =>
      withCfString(action, (ref) => AXUIElementPerformAction(element, ref)),
    setBoolean: (element, attribute, value) =>
      AXUIElementSetAttributeValue(element, attribute, value ? kCFBooleanTrue : kCFBooleanFalse),
    setString: (element, attribute, value) =>
      withCfString(value, (ref) => AXUIElementSetAttributeValue(element, attribute, ref)),
    settable: (element, attribute) =>
      AXUIElementIsAttributeSettable(element, attribute, settableScratch) === 0 &&
      settableScratch[0] === 1,
    windowId: (element) =>
      _AXUIElementGetWindow(element, windowIdScratch) === 0 ? windowIdScratch[0] : undefined,
    equal: CFEqual,
    arrayCount: (ref) => (isArray(ref) ? Number(CFArrayGetCount(ref)) : 0),
    arrayItem: CFArrayGetValueAtIndex,
    isElement: (ref): ref is CfRef => ref !== null && typeId(ref) === TYPE.element,
    toText: toString,
    toFlag: toBoolean,
    toNumber,
    toPoint: (ref) =>
      ref && typeId(ref) === TYPE.axValue && AXValueGetValue(ref, AX_VALUE_CGPOINT, pointScratch)
        ? { x: pointScratch[0]!, y: pointScratch[1]! }
        : null,
    toSize: (ref) =>
      ref && typeId(ref) === TYPE.axValue && AXValueGetValue(ref, AX_VALUE_CGSIZE, sizeScratch)
        ? { width: sizeScratch[0]!, height: sizeScratch[1]! }
        : null,
    release,
  };

  return {
    tree: makeAxTree(axPrimitives),
    /** On-screen windows of `pid`, front to back. */
    windows: (pid: number) => onScreenWindows(pid),
    /** Every app's normal on-screen windows, front to back. */
    stack: () => onScreenWindows(undefined, 0),
    /**
     * What macOS calls the app running as `pid`. The window list knows it without asking the app;
     * an app that owns no window is asked. Undefined when neither answers.
     */
    appName(pid: number): string | undefined {
      const list = CGWindowListCopyWindowInfo(ALL_WINDOWS, 0);
      try {
        const count = list && isArray(list) ? Number(CFArrayGetCount(list)) : 0;
        for (let i = 0; i < count; i++) {
          const entry = CFArrayGetValueAtIndex(list!, i);
          if (!entry || toNumber(CFDictionaryGetValue(entry, kCGWindowOwnerPID)) !== pid) continue;
          const name = toString(CFDictionaryGetValue(entry, kCGWindowOwnerName));
          if (name) return name;
        }
      } finally {
        release(list);
      }
      const app = application(pid);
      return (app && readStringAttribute(app, kAXTitle)) || undefined;
    },
    /**
     * Visible normal (layer-0) on-screen windows across all apps in front-to-back order,
     * with app name, optional window title, and logical bounds. In-process (~<2 ms).
     */
    listWindows(): ListedWindow[] {
      const list = CGWindowListCopyWindowInfo(ON_SCREEN_NO_DESKTOP, 0);
      if (!list) return [];
      try {
        if (!isArray(list)) return [];
        const count = Number(CFArrayGetCount(list));
        const results: ListedWindow[] = [];
        for (let i = 0; i < count; i++) {
          const entry = CFArrayGetValueAtIndex(list, i);
          if (!entry) continue;
          const layer = toNumber(CFDictionaryGetValue(entry, kCGWindowLayer)) ?? 0;
          if (layer !== 0) continue;
          const app = toString(CFDictionaryGetValue(entry, kCGWindowOwnerName));
          if (!app) continue;
          const id = toNumber(CFDictionaryGetValue(entry, kCGWindowNumber));
          if (id === null || !Number.isSafeInteger(id)) continue;
          const boundsDict = CFDictionaryGetValue(entry, kCGWindowBounds);
          if (
            !boundsDict ||
            typeId(boundsDict) !== TYPE.dictionary ||
            !CGRectMakeWithDictionaryRepresentation(boundsDict, rectScratch)
          ) {
            continue;
          }
          const width = rectScratch[2]!;
          const height = rectScratch[3]!;
          if (width < 1 || height < 1) continue;
          const rawTitle = toString(CFDictionaryGetValue(entry, kCGWindowName));
          const title = rawTitle && rawTitle.length > 0 ? rawTitle.slice(0, 200) : null;
          results.push({
            id,
            app,
            title,
            bounds: { x: rectScratch[0]!, y: rectScratch[1]!, width, height },
          });
        }
        return results;
      } finally {
        release(list);
      }
    },
    /**
     * Fast early-exit check for whether `pid` currently owns an on-screen normal (layer-0) window
     * (optionally matching `ownerName`), avoiding cross-process AX IPC on Tier-1 pidCache hits.
     */
    hasOnScreenWindow(pid: number, ownerName?: string): boolean {
      const list = CGWindowListCopyWindowInfo(ON_SCREEN_NO_DESKTOP, 0);
      if (!list) return false;
      const targetName =
        ownerName !== undefined && ownerName.length > 0
          ? CFStringCreateWithCString(null, ownerName, UTF8)
          : null;
      try {
        if (!isArray(list)) return false;
        const count = Number(CFArrayGetCount(list));
        for (let i = 0; i < count; i++) {
          const entry = CFArrayGetValueAtIndex(list, i);
          if (!entry) continue;
          const entryPid = toNumber(CFDictionaryGetValue(entry, kCGWindowOwnerPID));
          if (entryPid !== pid) continue;
          const layer = toNumber(CFDictionaryGetValue(entry, kCGWindowLayer)) ?? 0;
          if (layer !== 0) continue;
          if (targetName) {
            const owner = CFDictionaryGetValue(entry, kCGWindowOwnerName);
            if (!owner || !CFEqual(owner, targetName)) continue;
          }
          return true;
        }
        return false;
      } finally {
        release(targetName);
        release(list);
      }
    },
    /**
     * Deduplicated PIDs owning windows whose `kCGWindowOwnerName` equals `name`,
     * with layer-0 windows ordered before non-layer-0 windows.
     */
    pidsByWindowName(name: string): number[] {
      if (!name) return [];
      const targetName = CFStringCreateWithCString(null, name, UTF8);
      if (!targetName) return [];
      try {
        const onScreen = scanPidsByWindowName(ON_SCREEN_NO_DESKTOP, targetName);
        if (onScreen.length > 0) return onScreen;
        return scanPidsByWindowName(ALL_WINDOWS, targetName);
      } finally {
        release(targetName);
      }
    },
    /**
     * Posts one pointer transition to `pid` only, addressed to `window` so the
     * app handles it where `point` lies. The app need not be in front and the
     * user's pointer stays where it is.
     */
    postMouse,
    /**
     * Tells `pid` it became (or stopped being) the active app, as the window server does, without
     * changing the real front app. A press posted to an app that believes it is inactive raises its
     * window above other inactive apps'; one posted while it believes it is active leaves it put.
     * The flags are what AppKit sets on an activation that names a window.
     */
    postActivation(pid: number, window: PointerWindow, active: boolean) {
      const event = CGEventCreate(null);
      if (!event) return;
      try {
        // NSEventTypeAppKitDefined; subtype 1 is activated, 2 deactivated.
        CGEventSetType(event, 13);
        CGEventSetIntegerValueField(event, FIELD.windowNumber, window.id);
        const subtype = active ? 1 : 2;
        CGEventSetIntegerValueField(event, FIELD.appKitSubtype, subtype);
        CGEventSetIntegerValueField(event, FIELD.appKitSubtypeCopy, subtype);
        if (active) CGEventSetFlags(event, 0xc0000);
        timestamp(event);
        CGEventPostToPid(pid, event);
      } finally {
        release(event);
      }
    },
    /**
     * Makes `window` the key window of `pid`, which must believe it is active,
     * with a click just past the window's bottom-left corner that reaches no
     * view. The activation alone leaves no window key, and Chromium drops
     * mouse moves unless its window is key or main.
     */
    postKeyWindowClick(pid: number, window: PointerWindow) {
      const outside = { x: window.bounds.x - 1, y: window.bounds.y + window.bounds.height + 1 };
      postMouse(pid, window, outside, { kind: "down", button: "left", clickState: 1 });
      postMouse(pid, window, outside, { kind: "up", button: "left", clickState: 1 });
    },
    /** Posts one scroll wheel event to `pid` only, in pixels, at `point` of `window`. */
    postScroll(
      pid: number,
      window: PointerWindow,
      point: Point,
      wheel: { vertical: number; horizontal: number },
    ) {
      // kCGScrollEventUnitPixel, two wheels: vertical first. CGEventCreateScrollWheelEvent is
      // variadic, which arm64 passes on the stack, so its fixed-argument twin is called instead.
      const event = CGEventCreateScrollWheelEvent2(null, 0, 2, wheel.vertical, wheel.horizontal, 0);
      if (!event) return;
      try {
        CGEventSetLocation(event, { x: point.x, y: point.y });
        address(event, window, point);
        CGEventPostToPid(pid, event);
      } finally {
        release(event);
      }
    },
    /**
     * Presses the element of `window` at a point, or its nearest ancestor offering AXPress.
     * "uncertain": sent but unconfirmed, as when it opens a modal; never follow it with a click.
     */
    pressAt(pid: number, point: Point, window: PointerWindow): "pressed" | "none" | "uncertain" {
      const app = application(pid);
      if (!app) return "none";
      outPtr[0] = null;
      const error = AXUIElementCopyElementAtPosition(app, point.x, point.y, outPtr);
      let current = takeOutPtr();
      if (error !== 0 || !current) {
        release(current);
        return "none";
      }
      try {
        // The hit test covers every window of the app, so another one can be on top here.
        const owner = copyAttribute(current, kAXWindow);
        const ownerBounds = owner ? readAxWindowBounds(owner) : null;
        // Two windows can share one frame, so its number decides where macOS gives it.
        const ownerId =
          owner && _AXUIElementGetWindow(owner, windowIdScratch) === 0
            ? windowIdScratch[0]
            : undefined;
        release(owner);
        if (
          ownerId === undefined
            ? ownerBounds && !sameWindowBounds(ownerBounds, window.bounds)
            : ownerId !== window.id
        )
          return "none";
        for (let level = 0; current && level < 4; level++) {
          if (actionNames(current).includes("AXPress")) {
            const code = AXUIElementPerformAction(current, kAXPress);
            if (code === 0) return "pressed";
            if (code !== AX_ERROR_ACTION_UNSUPPORTED) return "uncertain";
          }
          const parent = copyAttribute(current, kAXParent);
          release(current);
          current = parent;
        }
        return "none";
      } finally {
        release(current);
      }
    },
    /**
     * Whether `pid` already exposes its web content fully. Chromium and WebKit
     * list actions such as AXPress on web elements only once an assistive app
     * has asked for the enhanced interface. Electron reads this back as set
     * once asked, but never AXManualAccessibility, so that cannot be the check.
     */
    webAccessibilityEnabled(pid: number): boolean {
      const app = application(pid);
      return app ? readBooleanAttribute(app, kAXEnhancedUserInterface) === true : false;
    },
    /**
     * Whether `pid` is an Electron app: only Electron answers
     * AXManualAccessibility. Its Chromium lists AXPress on web elements as soon
     * as any assistive app reads them, but performing it does nothing until
     * web accessibility is enabled.
     */
    isElectron(pid: number): boolean {
      const app = application(pid);
      return app ? readBooleanAttribute(app, kAXManualAccessibility) !== null : false;
    },
    /**
     * Asks `pid` to expose its web content fully: AXEnhancedUserInterface for
     * Chromium and WebKit, AXManualAccessibility for Electron. Chromium reports
     * an error for the first yet honors it, so the result is not meaningful.
     */
    enableWebAccessibility(pid: number) {
      const app = application(pid);
      if (!app) return;
      AXUIElementSetAttributeValue(app, kAXEnhancedUserInterface, kCFBooleanTrue);
      AXUIElementSetAttributeValue(app, kAXManualAccessibility, kCFBooleanTrue);
    },
    /**
     * Posts one key transition to `pid` only. The app need not be in front.
     * `text` replaces the characters the key would produce, so text typed this
     * way does not depend on the keyboard layout.
     */
    postKey(pid: number, keyCode: number, down: boolean, flags: number, text?: string) {
      const event = CGEventCreateKeyboardEvent(null, keyCode, down);
      if (!event) return;
      try {
        CGEventSetFlags(event, flags);
        if (text) {
          const units = Buffer.from(text, "utf16le");
          CGEventKeyboardSetUnicodeString(event, units.length / 2, units);
        }
        CGEventPostToPid(pid, event);
      } finally {
        release(event);
      }
    },
    /** The process owning the topmost accessibility element at a screen point. */
    pidAt(point: readonly [number, number]): number | undefined {
      outPtr[0] = null;
      const error = AXUIElementCopyElementAtPosition(systemWide, point[0], point[1], outPtr);
      const element = takeOutPtr();
      if (error !== 0 || !element) {
        release(element);
        return undefined;
      }
      try {
        return AXUIElementGetPid(element, pidScratch) === 0 ? pidScratch[0]! : undefined;
      } finally {
        release(element);
      }
    },
    /** Whether this process may read and drive other apps (Accessibility). */
    isAccessibilityTrusted: () => AXIsProcessTrusted(),
    /**
     * Whether this process may capture other apps' windows (Screen Recording).
     * macOS binds Screen Recording TCC permission at process start, so caching `true`
     * avoids ~6 ms of redundant TCC Mach IPC per screenshot without ever caching a stale `false`.
     */
    canCaptureScreen: (() => {
      let granted = false;
      return () => {
        if (granted) return true;
        granted = CGPreflightScreenCaptureAccess();
        return granted;
      };
    })(),
    /** Whether the login window covers the session, when macOS lists no app's windows. */
    screenLocked(): boolean {
      const session = CGSessionCopyCurrentDictionary();
      if (!session) return false;
      const locked = CFDictionaryGetValue(session, kScreenIsLocked);
      const answer = locked !== null && toBoolean(locked) === true;
      release(session);
      return answer;
    },
    /** Zero-disk in-memory window PNG/JPEG capture. */
    windowImageBuffer,
    windowImage,
    imageFromPng,
    encodeImage,
    drawnRegions,
    /** Zero-disk in-memory window PNG capture. */
    windowPngBuffer,
    /**
     * Writes one window, at most `maxSide` pixels on its long edge, as a PNG at `path`, in this
     * process: about 10-30 ms where `screencapture` and `sips` take 100-250. Undefined when the
     * window server gives no image within `timeoutMs`, or none at all, such as for a window on
     * another Space.
     */
    windowPng: async (windowId: number, maxSide: number, path: string, timeoutMs: number) => {
      const captured = await windowPngBuffer(windowId, maxSide, timeoutMs);
      if (!captured) return undefined;
      try {
        await NodeFSP.writeFile(path, captured.data);
        return { width: captured.width, height: captured.height };
      } catch {
        return undefined;
      }
    },
    /** Delivered button releases, including synthesized input, in this login session. */
    pointerReleaseCount: (button: "left" | "right") =>
      CGEventSourceCounterForEventType(0, button === "left" ? 2 : 4),
    /** A left-button drag event. AppKit text selection requires a click count of one. */
    postDrag(point: { x: number; y: number }, phase: "down" | "move" | "up") {
      const event = CGEventCreateMouseEvent(
        null,
        phase === "down" ? 1 : phase === "up" ? 2 : 6,
        point,
        0,
      );
      if (!event) return;
      try {
        // kCGMouseEventClickState. Leaving this at zero moves the cursor but
        // TextEdit ignores the drag for selection.
        CGEventSetIntegerValueField(event, 1, 1);
        CGEventPost(0, event);
      } finally {
        release(event);
      }
    },
    /** The pointer's location in global logical points. */
    pointer(): { x: number; y: number } {
      const event = CGEventCreate(null);
      if (!event) return { x: 0, y: 0 };
      try {
        const point = CGEventGetLocation(event);
        return { x: point.x, y: point.y };
      } finally {
        release(event);
      }
    },
    frontProcess,
    frontmostPid: () => frontProcess()?.pid,
    /**
     * Puts `app` back in front with `window` on top, as the window server does when the user picks
     * it, falling back to the app's own window choice, then to accessibility. AXFrontmost alone waits
     * on the app, which can block for the whole accessibility timeout, and raises all its windows.
     */
    bringToFront(app: FrontProcess, window: number): boolean {
      psnScratch[0] = app.psn;
      const front = (id: number) =>
        _SLPSSetFrontProcessWithOptions(psnScratch, id, CPS_CAUSED_BY_USER | CPS_DONT_UNHIDE) === 0;
      return front(window) || (window !== 0 && front(0)) || activate(app.pid);
    },
    /** Seconds since the user last pressed a mouse button; posted events do not count. */
    secondsSinceUserClick: () => Math.min(...MOUSE_DOWN_TYPES.map(secondsSince)),
    /** Whether the user holds the key with this virtual key code down. */
    keyHeld: (keyCode: number) => CGEventSourceKeyState(HID_SYSTEM_STATE, keyCode),
    /** The value and selected text of `pid`'s focused element; xa11y can't read a selection. */
    focusedText(pid: number): { value: string | null; selected: string | null } | null {
      const app = application(pid);
      if (!app) return null;
      const focused = copyAttribute(app, kAXFocusedUIElement);
      if (!focused) return null;
      try {
        const values = copyMultipleAttributes(focused, FOCUSED_TEXT_ATTRS);
        if (!values) return { value: null, selected: null };
        try {
          const count = Number(CFArrayGetCount(values));
          return {
            value: count >= 1 ? toString(CFArrayGetValueAtIndex(values, 0)) : null,
            selected: count >= 2 ? toString(CFArrayGetValueAtIndex(values, 1)) : null,
          };
        } finally {
          release(values);
        }
      } finally {
        release(focused);
      }
    },
    /**
     * Where keys posted to `pid` go: its focused element, or undefined when it reports none.
     * `secure` also covers an element whose role cannot be read, which might be a password field.
     */
    keyTarget(pid: number): { readonly bounds: Rect | null; readonly secure: boolean } | undefined {
      const app = application(pid);
      const focused = app ? copyAttribute(app, kAXFocusedUIElement) : null;
      if (!focused) return undefined;
      try {
        const role = readStringAttribute(focused, kAXRole);
        const subrole = readStringAttribute(focused, kAXSubrole);
        return {
          bounds: readAxWindowBounds(focused),
          secure: role === null || /password|secure/i.test(`${role} ${subrole ?? ""}`),
        };
      } finally {
        release(focused);
      }
    },
    /**
     * The virtual key that produces `character` on the user's current layout, or undefined when no
     * plain key does. Shortcuts are matched by the character a key produces, so posting the US key
     * for "a" on a French keyboard would send "q".
     */
    layoutKeyCode(character: string): number | undefined {
      layoutKeys ??= readLayoutKeys();
      return layoutKeys.get(character);
    },
    /** Top-level menu bar items of `pid`. xa11y's tree omits the menu bar. */
    menuBar(pid: number): MenuItem[] {
      const app = application(pid);
      if (!app) return [];
      const bar = copyAttribute(app, kAXMenuBar);
      if (!bar) return [];
      try {
        const children = copyAttribute(bar, kAXChildren);
        if (!children) return [];
        try {
          if (!isArray(children)) return [];
          const count = Number(CFArrayGetCount(children));
          const items: MenuItem[] = [];
          for (let i = 0; i < count; i++) {
            const child = CFArrayGetValueAtIndex(children, i);
            if (child) items.push(createMenuItem(child));
          }
          return items;
        } finally {
          release(children);
        }
      } finally {
        release(bar);
      }
    },
    /**
     * Top-level menu bar titles of `pid` in bar order (Apple menu at index 0),
     * reading only `AXTitle` and releasing all CoreFoundation refs immediately.
     */
    menuBarTitles(pid: number): (string | null)[] {
      const app = application(pid);
      if (!app) return [];
      const bar = copyAttribute(app, kAXMenuBar);
      if (!bar) return [];
      try {
        const children = copyAttribute(bar, kAXChildren);
        if (!children) return [];
        try {
          if (!isArray(children)) return [];
          const count = Number(CFArrayGetCount(children));
          const titles: (string | null)[] = new Array(count);
          for (let i = 0; i < count; i++) {
            const child = CFArrayGetValueAtIndex(children, i);
            titles[i] = child ? readStringAttribute(child, kAXTitle) : null;
          }
          return titles;
        } finally {
          release(children);
        }
      } finally {
        release(bar);
      }
    },
    /** Bounds of `pid`'s currently focused/key AX window, if any. */
    focusedWindowBounds(pid: number): Rect | null {
      const app = application(pid);
      if (!app) return null;
      const win = copyAttribute(app, kAXFocusedWindow);
      if (!win) return null;
      try {
        return readAxWindowBounds(win);
      } finally {
        release(win);
      }
    },
    /**
     * Sizes and/or positions `pid`'s primary window via AXPosition and AXSize,
     * optionally centering it on the display it occupies.
     */
    stageWindow(
      pid: number,
      opts: {
        readonly width?: number | undefined;
        readonly height?: number | undefined;
        readonly x?: number | undefined;
        readonly y?: number | undefined;
        readonly center?: boolean | undefined;
      },
    ): { readonly bounds: Rect } | undefined {
      const win = copyPrimaryAxWindow(pid);
      if (!win) return undefined;
      try {
        const current = readAxWindowBounds(win);
        if (!current) return undefined;
        const targetWidth = opts.width ?? current.width;
        const targetHeight = opts.height ?? current.height;
        let targetX = opts.x ?? current.x;
        let targetY = opts.y ?? current.y;
        if (opts.center) {
          displayCountScratch[0] = 0;
          displayIdScratch[0] = 0;
          const err = CGGetDisplaysWithRect(current, 1, displayIdScratch, displayCountScratch);
          const displayId =
            err === 0 && displayCountScratch[0]! > 0 ? displayIdScratch[0]! : CGMainDisplayID();
          const mainId = CGMainDisplayID();
          const screen = CGDisplayBounds(displayId);
          const menuBarOffset = displayId === mainId ? 25 : 0;
          if (opts.x === undefined) {
            targetX = Math.round(screen.x + (screen.width - targetWidth) / 2);
          }
          if (opts.y === undefined) {
            const usableHeight = Math.max(100, screen.height - menuBarOffset);
            targetY = Math.max(
              screen.y + menuBarOffset,
              Math.round(screen.y + menuBarOffset + (usableHeight - targetHeight) / 2),
            );
          }
        }
        const setPosition = (x: number, y: number) => {
          pointScratch[0] = x;
          pointScratch[1] = y;
          const posVal = AXValueCreate(AX_VALUE_CGPOINT, pointScratch);
          if (!posVal) return false;
          try {
            return AXUIElementSetAttributeValue(win, kAXPosition, posVal) === 0;
          } finally {
            release(posVal);
          }
        };
        const setSize = (width: number, height: number) => {
          sizeScratch[0] = width;
          sizeScratch[1] = height;
          const sizeVal = AXValueCreate(AX_VALUE_CGSIZE, sizeScratch);
          if (!sizeVal) return false;
          try {
            return AXUIElementSetAttributeValue(win, kAXSize, sizeVal) === 0;
          } finally {
            release(sizeVal);
          }
        };
        const wantsMove = opts.x !== undefined || opts.y !== undefined || opts.center === true;
        const wantsResize = opts.width !== undefined || opts.height !== undefined;
        if (wantsMove) setPosition(targetX, targetY);
        if (wantsResize) setSize(targetWidth, targetHeight);
        // Re-apply position after resize in case macOS clamped the initial move against old size.
        if (wantsMove && wantsResize) setPosition(targetX, targetY);
        const finalBounds = readAxWindowBounds(win) ?? {
          x: targetX,
          y: targetY,
          width: targetWidth,
          height: targetHeight,
        };
        return { bounds: finalBounds };
      } finally {
        release(win);
      }
    },
  };
}

export async function loadMacNative() {
  return (cachedInstance ??= createMacNative());
}

export type MacNative = Awaited<ReturnType<typeof loadMacNative>>;
