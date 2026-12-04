import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WindowHandle } from "./types";

const run = promisify(execFile);

/**
 * How a browser can be driven from outside through macOS scripting:
 *
 * - "chromium": can create normal and incognito windows and say which is which.
 * - "safari":   can create normal windows. A private one is made by pressing
 *               Safari's own menu item, which needs the Accessibility
 *               permission on top.
 * - "firefox":  can only list and close windows. Its windows are opened on
 *               the command line and then picked out as "the one window that
 *               wasn't there before".
 */
export type ScriptingKind = "chromium" | "safari" | "firefox";

/**
 * Switches for a Chrome-family browser that the launcher has to start. They
 * keep it from greeting us with things that sit on top of the page or wait
 * for an answer: the first-run welcome, "make this your default browser",
 * and "restore pages?" after it was force-quit. The last one keeps it
 * drawing windows that are hidden behind others (Opera stops otherwise,
 * and their live pictures go black). They last for that run only.
 */
const QUIET_START = [
  "--no-first-run",
  "--no-default-browser-check",
  "--hide-crash-restore-bubble",
  "--disable-backgrounding-occluded-windows",
];

async function isRunning(appPath: string): Promise<boolean> {
  try {
    // pgrep exits with an error when nothing matches.
    await run("/usr/bin/pgrep", ["-f", `${appPath}/Contents/MacOS/`]);
    return true;
  } catch {
    return false;
  }
}

/** macOS's "the user hasn't allowed this app to control that one". */
const NOT_ALLOWED = -1743;
/**
 * Long enough to answer the one-time macOS permission prompt, which blocks
 * the script while it is on screen.
 */
const SCRIPT_TIMEOUT_MS = 60_000;

/**
 * Runs inside `osascript -l JavaScript`. The request arrives as one JSON
 * argument and is never spliced into the source, so a URL can't turn into
 * script. Replies are JSON too.
 */
const SCRIPT = String.raw`
ObjC.import("AppKit");
ObjC.import("CoreGraphics");

// The running browser: its process id and the moment it was started, or pid
// 0 when it isn't running. Asking needs no permission and, unlike talking to
// the app, never launches it. Together the two identify one run of the
// browser, which is what a window id is only meaningful within.
function runningApp(appPath) {
  var none = { pid: 0, startedAt: 0, hidden: false };
  var bundle = $.NSBundle.bundleWithPath(appPath);
  if (bundle.isNil()) return none;
  var copies = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(
    bundle.bundleIdentifier
  );
  var best = null;
  for (var i = 0; i < copies.count; i++) {
    var copy = copies.objectAtIndex(i);
    var date = copy.launchDate;
    var startedAt = date.isNil() ? 0 : Math.round(date.timeIntervalSince1970 * 1000);
    // A second, short-lived copy exists while a command-line request is
    // being handed over. The one that has been running longest is the real
    // browser.
    var older = !best || (startedAt !== 0 && (best.startedAt === 0 || startedAt < best.startedAt));
    if (older) {
      best = { pid: copy.processIdentifier, startedAt: startedAt, hidden: !!copy.hidden };
    }
  }
  return best || none;
}

function pidOf(appPath) {
  return runningApp(appPath).pid;
}

// Every ordinary window of a process as the window server lists it, front
// to back. Any app may read this.
function onScreenWindows(pid) {
  var info = $.CGWindowListCopyWindowInfo(1 | 16, 0);
  return ObjC.deepUnwrap(ObjC.castRefToObject(info)).filter(function (w) {
    return w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0;
  });
}

// The window server's number for one of the browser's windows, which is
// what a picture of the window is taken by. Null if it can't be pinned down.
function screenIdOf(request, windowId) {
  var listed = onScreenWindows(pidOf(request.appPath));
  if (request.kind !== "chromium") {
    // Safari and Firefox use the window server's number as the window's id.
    return listed.some(function (w) { return w.kCGWindowNumber === windowId; }) ? windowId : null;
  }
  // Chromium browsers number their windows themselves, so match on where the
  // window is. Ours was just made, so it is the frontmost one in that spot.
  var at = Application(request.appPath).windows.byId(windowId).bounds();
  for (var i = 0; i < listed.length; i++) {
    var b = listed[i].kCGWindowBounds;
    if (b.X === at.x && b.Y === at.y && b.Width === at.width && b.Height === at.height) {
      return listed[i].kCGWindowNumber;
    }
  }
  return null;
}

// The reply for a window that is now open and can be found again.
// "startedBrowser": the browser wasn't running and we launched it for this.
// "startWindows": when we started the browser, the windows it put up by
// itself (its start page, the session it brought back). Close may quit a
// browser it started as long as nothing but these is left.
function opened(request, windowId, startedBrowser, startWindows) {
  var app = runningApp(request.appPath);
  var screenId = waitUntil(function () { return screenIdOf(request, windowId); }, 2);
  return {
    ok: true,
    windowId: windowId,
    pid: app.pid,
    startedAt: app.startedAt,
    screenId: screenId,
    startedBrowser: startedBrowser === true,
    startWindows: startedBrowser === true && startWindows ? startWindows : undefined,
  };
}

// Turns an error from pressing something in another app's interface into a
// reply. macOS words a missing Accessibility permission as "not allowed
// assistive access"; anything else is the interface not being in the state
// we expected, which is worth reporting as what it is.
function interfaceProblem(error) {
  if (error.errorNumber === -1743) throw error;
  var message = String(error.message || error);
  var refused = error.errorNumber === -25211 || /assistive access/i.test(message);
  return { ok: false, code: null, needsAccessibility: refused, message: message };
}

// Whether this process may take pictures of other apps' windows (the Screen
// Recording permission). Asking doesn't bring up the permission prompt.
function mayCapture() {
  try {
    ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
    return !!$.CGPreflightScreenCaptureAccess();
  } catch (error) {
    return null;
  }
}

function waitUntil(test, seconds) {
  var deadline = Date.now() + seconds * 1000;
  for (;;) {
    var value = null;
    try { value = test(); } catch (e) {}
    if (value) return value;
    if (Date.now() >= deadline) return null;
    delay(0.2);
  }
}

// Starts a browser that isn't running and waits until it answers and has put
// up its own first window. Hands back a fresh connection to it: one made
// before the browser was up can go stale while it starts.
function coldStart(appPath) {
  // It may already be on its way up, started with switches of our choosing.
  if (pidOf(appPath) === 0) Application(appPath).launch();
  waitUntil(function () { return Application(appPath).windows.length > 0; }, 12);
  delay(0.7);
  return Application(appPath);
}

// A page of the browser's own rather than one from the web: its new-tab
// page, start page, speed dial and so on. Each browser names these its own
// way, so the test is simply "not a web address".
function isOwnPage(url) {
  url = String(url || "");
  // Edge's new-tab page is the exception: it lives on the web.
  if (/^https:\/\/ntp\.msn\.com\//i.test(url)) return true;
  return !/^(https?|file):/i.test(url);
}

// A browser that we had to start puts up a window of its own showing its
// start page. Once ours is open, that one is only clutter, and it would keep
// the browser from counting as empty when our windows are closed again.
// Anything the browser brought back from the web (restored tabs, a home
// page) is the user's: leave it.
function closeBlankStartWindows(request, app, keepId) {
  if (request.kind === "firefox") return; // it can't say what a window shows
  app.windows.id().forEach(function (id) {
    if (String(id) === String(keepId)) return;
    try {
      var win = app.windows.byId(id);
      var blank;
      if (request.kind === "chromium") {
        var tabs = win.tabs();
        blank = win.mode() === "normal" && tabs.length === 1 && isOwnPage(tabs[0].url());
      } else {
        blank = win.visible() && win.tabs.length === 1 && isOwnPage(win.currentTab.url());
      }
      if (blank) win.close();
    } catch (error) {}
  });
}

function makeChromiumWindow(app, properties) {
  var before = app.windows.id();
  try {
    var made = app.Window(properties).make().id();
    if (before.indexOf(made) === -1) return made;
    // Not a new window, so not one to claim. Fall through to looking for it.
    throw new Error("The browser didn't say which window it made.");
  } catch (error) {
    // Opera makes the window and then reports a failure anyway, so look for
    // the window that wasn't there a moment ago.
    var fresh = app.windows.id().filter(function (id) {
      return before.indexOf(id) === -1;
    });
    if (fresh.length === 1) return fresh[0];
    throw error;
  }
}

function openChromium(request) {
  var wasClosed = request.justStarted === true || pidOf(request.appPath) === 0;
  var app = wasClosed ? coldStart(request.appPath) : Application(request.appPath);
  var startWindows = wasClosed ? app.windows.id() : null;
  var id = makeChromiumWindow(app, request.private ? { mode: "incognito" } : {});
  // Never report a private window that isn't one. A browser that has
  // private browsing switched off hands back a normal window instead.
  if (request.private && app.windows.byId(id).mode() !== "incognito") {
    app.windows.byId(id).close();
    return {
      ok: false,
      code: null,
      privateUnavailable: true,
      message: "The browser opened a normal window when asked for a private one.",
    };
  }
  // A window that was made an instant ago may not have its tab yet.
  var loaded = waitUntil(function () {
    app.windows.byId(id).activeTab.url = request.url;
    return true;
  }, 4);
  if (!loaded) throw new Error("The new window never became ready for an address.");
  app.activate();
  if (wasClosed) {
    delay(0.8); // the browser's own window can turn up a little after ours
    closeBlankStartWindows(request, app, id);
  }
  return opened(request, id, wasClosed, startWindows);
}

// Presses File > New Private Window in Safari, which has no command for it.
// The item is found by its shortcut (Shift-Command-N) rather than its title,
// which changes with the system language. Pressing a menu item in another
// app is what needs the Accessibility permission.
function pressNewPrivateWindow(pid) {
  var process = Application("System Events").processes.whose({ unixId: pid })[0];
  var items = process.menuBars[0].menuBarItems[2].menus[0].menuItems;
  var keys = items.attributes.byName("AXMenuItemCmdChar").value();
  var modifiers = items.attributes.byName("AXMenuItemCmdModifiers").value();
  for (var i = 0; i < keys.length; i++) {
    // Modifiers value 1 is Shift together with Command.
    if (String(keys[i]).toUpperCase() === "N" && modifiers[i] === 1) {
      process.frontmost = true;
      items[i].click();
      return true;
    }
  }
  return false;
}

function openSafariPrivate(app, request) {
  var before = app.windows.id();
  try {
    if (!pressNewPrivateWindow(pidOf(request.appPath))) {
      return { ok: false, code: null, message: "The browser's New Private Window menu item wasn't found." };
    }
  } catch (error) {
    return interfaceProblem(error);
  }
  var fresh = waitUntil(function () {
    var ids = app.windows.id().filter(function (id) { return before.indexOf(id) === -1; });
    return ids.length === 1 ? ids : null;
  }, 6);
  if (!fresh) {
    return { ok: false, code: null, message: "The browser didn't open a private window." };
  }
  app.windows.byId(fresh[0]).currentTab.url = request.url;
  return opened(request, fresh[0], false);
}

function openSafari(request) {
  var wasClosed = request.justStarted === true || pidOf(request.appPath) === 0;
  var app = wasClosed ? coldStart(request.appPath) : Application(request.appPath);
  if (request.private) return openSafariPrivate(app, request);
  var startWindows = wasClosed ? app.windows.id() : null;

  // The new document's window is found as the one that wasn't there before.
  // Taking "the front window" instead would be wrong whenever another window
  // comes forward at the same moment, and Close would then shut a window the
  // launcher never opened.
  var before = app.windows.id();
  app.Document({ url: request.url }).make();
  var fresh = waitUntil(function () {
    var ids = app.windows.id().filter(function (w) { return before.indexOf(w) === -1; });
    return ids.length === 1 ? ids : null;
  }, 6);
  app.activate();
  if (!fresh) {
    return { ok: true, unidentified: "The browser opened the page, but its new window couldn't be picked out." };
  }
  if (wasClosed) {
    delay(0.8); // the browser's own window can turn up a little after ours
    closeBlankStartWindows(request, app, fresh[0]);
  }
  return opened(request, fresh[0], wasClosed, startWindows);
}

// Ids of the real browser windows, ignoring panels and tooltips. Each property
// is read for all windows at once: Firefox lists helper windows that can't be
// asked about one by one.
function browserWindowIds(app) {
  for (var attempt = 0; attempt < 3; attempt++) {
    var ids = app.windows.id();
    var visible = app.windows.visible();
    var resizable = app.windows.resizable();
    // The three lists only line up if no window came or went in between.
    if (visible.length === ids.length && resizable.length === ids.length) {
      return ids.filter(function (id, i) { return visible[i] && resizable[i]; });
    }
  }
  throw new Error("The browser's windows kept changing.");
}

function windowList(appPath, ids) {
  var app = runningApp(appPath);
  return { ok: true, pid: app.pid, startedAt: app.startedAt, ids: ids };
}

function listWindows(request) {
  var running = pidOf(request.appPath) !== 0;
  return windowList(request.appPath, running ? browserWindowIds(Application(request.appPath)) : []);
}

// For a browser that has just been started: waits until its windows have
// stopped appearing. Whatever it brings back by itself (a home page, the
// last session) is then known before we add a window of our own.
function awaitSettledWindows(request) {
  var app = Application(request.appPath);
  var deadline = Date.now() + request.seconds * 1000;
  var last = null;
  var since = 0;
  for (;;) {
    var now = null;
    try {
      if (pidOf(request.appPath) !== 0) now = browserWindowIds(app).slice().sort().join(",");
    } catch (error) {}
    if (now) {
      if (now !== last) { last = now; since = Date.now(); }
      else if (Date.now() - since >= 2500) return windowList(request.appPath, browserWindowIds(app));
    }
    if (Date.now() >= deadline) {
      return { ok: false, code: null, message: "The browser's windows didn't settle after it started." };
    }
    delay(0.3);
  }
}

// Waits for windows that are not in request.known, then a little longer in
// case more than one turns up.
function awaitNewWindows(request) {
  var app = Application(request.appPath);
  var fresh = function () {
    if (pidOf(request.appPath) === 0) return null;
    var ids = browserWindowIds(app).filter(function (id) {
      return request.known.indexOf(id) === -1;
    });
    return ids.length > 0 ? ids : null;
  };
  if (!waitUntil(fresh, request.seconds)) return windowList(request.appPath, []);
  delay(0.8);
  return windowList(request.appPath, fresh() || []);
}

function isMinimized(win) {
  // The property has a different name in Chromium browsers.
  try { return !!win.miniaturized(); } catch (e) {}
  try { return !!win.minimized(); } catch (e) {}
  return false;
}

// The window behind a handle, or null if it is gone.
function windowFor(request, running, handle) {
  // Window ids start over when a browser restarts, so a handle from an
  // earlier run could now point at a window we never opened.
  var sameRun = running.pid !== 0 && handle.pid === running.pid &&
    handle.startedAt === running.startedAt;
  if (!sameRun) return null;
  var win = Application(request.appPath).windows.byId(handle.windowId);
  if (!win.exists()) return null;
  // Safari goes on listing a window for a while after it was closed, only no
  // longer visible. Out of sight but neither in the Dock nor hidden along
  // with the whole app means closed.
  if (request.kind === "safari" && !running.hidden) {
    var visible = true;
    try { visible = win.visible(); } catch (e) {}
    if (!visible && !isMinimized(win)) return null;
  }
  return win;
}

// The ids of the windows the browser has open, of any kind, ours or not.
function openWindowIds(request, app) {
  if (request.kind === "chromium") return app.windows.id();
  if (request.kind === "firefox") return browserWindowIds(app);
  // Safari goes on listing closed windows for a while, invisible.
  return app.windows().filter(function (w) {
    try { return w.visible() || isMinimized(w); } catch (e) { return false; }
  }).map(function (w) { return w.id(); });
}

// Asks a browser to quit the way the Dock's Quit does. Safari quietly
// ignores the scripting "quit" command sent from here, but not this.
function quitApp(appPath, app) {
  var running = runningApp(appPath);
  if (running.pid !== 0) {
    var copy = $.NSRunningApplication.runningApplicationWithProcessIdentifier(running.pid);
    if (!copy.isNil() && copy.terminate) return;
  }
  try { app.quit(); } catch (error) {}
}

// request.quitRuns: runs of this browser that the launcher itself started.
// If the browser is still on one of them and closing left it with no windows
// at all, it is quit as well, so nothing of the user's can be open in it.
//
// This happens here, in the same breath as the closing, on purpose: Safari
// answers the first question from a new script by opening a Start Page
// window if it has none, which would undo the very emptiness being checked.
function closeWindows(request) {
  var running = runningApp(request.appPath);
  var touched = false;
  // One of "closed", "gone" or "stuck" per handle, in the order they came.
  var outcomes = request.handles.map(function (handle) {
    var win = windowFor(request, running, handle);
    // Helper windows our opening left behind (an empty private window, in
    // some Firefox-based browsers) go with it, whether or not it is still
    // there.
    (handle.companions || []).forEach(function (id) {
      try {
        if (handle.pid !== running.pid || handle.startedAt !== running.startedAt) return;
        var extra = Application(request.appPath).windows.byId(id);
        if (extra.exists()) { touched = true; extra.close(); }
      } catch (error) {}
    });
    if (!win) return "gone";
    touched = true;
    win.close();
    // A page can ask "leave this site?" and keep its window open.
    var went = waitUntil(function () { return !win.exists() || !win.visible(); }, 3);
    return went ? "closed" : "stuck";
  });

  var quit = false;
  var run = (request.quitRuns || []).filter(function (r) {
    return running.pid !== 0 && r.pid === running.pid && r.startedAt === running.startedAt;
  })[0];
  // Only when a window was actually found: otherwise this script hasn't
  // spoken to the browser yet, and speaking to it now could open a window.
  if (run && touched) {
    var app = Application(request.appPath);
    // Its own start window may have turned up only after ours was opened.
    closeBlankStartWindows(request, app, null);
    // What may be left for it still to count as ours: the windows the
    // browser put up by itself when we started it. Quitting keeps those for
    // next time, as quitting always does. A window opened since (by you)
    // means it is in use, and it stays.
    var theirs = (run.startWindows || []).map(String);
    var onlyTheirs = function () {
      return openWindowIds(request, app).every(function (id) {
        return theirs.indexOf(String(id)) !== -1;
      });
    };
    // Windows that were just closed can take a moment to go.
    var empty = waitUntil(onlyTheirs, 2.5);
    if (empty) {
      // Check that it really went, and ask once more if it didn't.
      var gone = function () { return pidOf(request.appPath) === 0; };
      for (var asked = 0; asked < 2 && !quit; asked++) {
        quitApp(request.appPath, app);
        quit = waitUntil(gone, 4) === true;
      }
    }
  }
  return { ok: true, outcomes: outcomes, quit: quit };
}

// What each window is showing right now, in the order the handles came in.
// Whether macOS itself still shows this window of the browser's. Used to
// double-check a "gone": a browser that is busy (with thirty windows opening
// at once, say) can answer that a window doesn't exist when it does, and a
// window forgotten that way drops off the list for good.
function stillOnScreen(handle, cache) {
  if (typeof handle.screenId !== "number") return false;
  if (!cache[handle.pid]) {
    cache[handle.pid] = onScreenWindows(handle.pid).map(function (w) {
      return w.kCGWindowNumber;
    });
  }
  return cache[handle.pid].indexOf(handle.screenId) !== -1;
}

// Whether every bit of a window is covered by the windows in front of it.
// macOS then tells the browser its window can't be seen, and some browsers
// stop drawing it until it shows again. stack: macOS's on-screen windows,
// front to back. A window that isn't on screen at all (minimised, on
// another desktop) doesn't count as covered.
function fullyCovered(screenId, stack) {
  var at = -1;
  for (var i = 0; i < stack.length; i++) {
    if (stack[i].kCGWindowNumber === screenId) { at = i; break; }
  }
  if (at <= 0) return false;
  var me = stack[at].kCGWindowBounds;
  var above = stack.slice(0, at).map(function (w) { return w.kCGWindowBounds; });
  // Points every 6 screen points, edges included: a sliver is enough to count
  // as seen.
  for (var y = me.Y + 1; y < me.Y + me.Height; y += 6) {
    for (var x = me.X + 1; x < me.X + me.Width; x += 6) {
      var hit = false;
      for (var k = 0; k < above.length && !hit; k++) {
        var b = above[k];
        hit = x >= b.X && x < b.X + b.Width && y >= b.Y && y < b.Y + b.Height;
      }
      if (!hit) return false;
    }
  }
  return true;
}

function describeWindows(request) {
  var running = runningApp(request.appPath);
  var onScreen = {};
  var stack = null;
  var windows = request.handles.map(function (handle) {
    var win = windowFor(request, running, handle);
    if (!win) return { open: stillOnScreen(handle, onScreen) };
    var info = { open: true };
    if (typeof handle.screenId === "number") {
      try {
        if (!stack) {
          stack = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0)))
            .filter(function (w) { return w.kCGWindowLayer === 0; });
        }
        info.hidden = fullyCovered(handle.screenId, stack);
      } catch (error) {}
    }
    try {
      if (request.kind === "chromium") {
        info.title = win.activeTab.title();
        info.url = win.activeTab.url();
      } else if (request.kind === "safari") {
        info.title = win.currentTab.name();
        info.url = win.currentTab.url();
      } else {
        // Firefox only gives the window's name, which is the page title.
        info.title = win.name();
      }
    } catch (error) {}
    return info;
  });
  return { ok: true, windows: windows, mayCapture: mayCapture() };
}

// Brings a browser in front of the other apps with only its frontmost
// window. The ordinary way of activating an app brings all of its windows
// forward together, so a window's incognito twin would come along.
function activateFrontWindowOnly(appPath) {
  var pid = runningApp(appPath).pid;
  var bundle = $.NSBundle.bundleWithPath(appPath);
  var copies = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(
    bundle.bundleIdentifier
  );
  for (var i = 0; i < copies.count; i++) {
    var copy = copies.objectAtIndex(i);
    // 2 is "in front of whatever is active now", without "all windows".
    if (copy.processIdentifier === pid) return !!copy.activateWithOptions(2);
  }
  return false;
}

// Brings one window to the front of everything, and only that one.
function focusWindow(request) {
  var running = runningApp(request.appPath);
  var win = windowFor(request, running, request.handle);
  if (!win) return { ok: true, gone: true };
  if (isMinimized(win)) {
    try { win.miniaturized = false; } catch (e) {
      try { win.minimized = false; } catch (e2) {}
    }
  }
  // Front of its own app first, then the app in front of the others.
  try { win.index = 1; } catch (e) {}
  var app = Application(request.appPath);
  var alone = false;
  try { alone = activateFrontWindowOnly(request.appPath); } catch (e) {}
  // If macOS won't do it that way, all of the browser's windows coming
  // forward still beats none.
  if (!alone) app.activate();
  // Did it really end up in front of the browser's other windows?
  var front = null;
  try {
    front = request.kind === "firefox" ? browserWindowIds(app)[0] : app.windows.id()[0];
  } catch (e) {}
  return {
    ok: true,
    gone: false,
    inFront: String(front) === String(request.handle.windowId),
    alone: alone,
  };
}

// ---- Acting on windows that are already open --------------------------------
// Each of these answers with one outcome per handle, in the order they came:
// "done", "gone" (the window isn't there any more) or "unsupported".

// Sends each window to a new address. Firefox can't be told this way.
function navigateWindows(request) {
  var running = runningApp(request.appPath);
  var outcomes = request.handles.map(function (handle) {
    var win = windowFor(request, running, handle);
    if (!win) return "gone";
    if (request.kind === "chromium") win.activeTab.url = request.url;
    else if (request.kind === "safari") win.currentTab.url = request.url;
    else return "unsupported";
    return "done";
  });
  return { ok: true, outcomes: outcomes };
}

// Firefox has neither a command nor a menu item for this; it answers
// "unsupported" and the caller swaps its window for a fresh one instead.
function reloadWindows(request) {
  var running = runningApp(request.appPath);
  var outcomes = request.handles.map(function (handle) {
    var win = windowFor(request, running, handle);
    if (!win) return "gone";
    if (request.kind === "chromium") {
      win.activeTab.reload();
      return "done";
    }
    if (request.kind === "safari") {
      // Safari has no reload command; giving a tab its own address again
      // loads it afresh.
      var tab = win.currentTab;
      tab.url = tab.url();
      return "done";
    }
    return "unsupported";
  });
  return { ok: true, outcomes: outcomes };
}

// Where each window is on the screen, or null for one that is gone.
function boundsOfWindows(request) {
  var running = runningApp(request.appPath);
  var bounds = request.handles.map(function (handle) {
    var win = windowFor(request, running, handle);
    if (!win) return null;
    var b = win.bounds();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  });
  return { ok: true, bounds: bounds };
}

// The part of the main screen that windows may use, measured from the top
// left corner the way window positions are.
function screenArea() {
  var visible = $.NSScreen.mainScreen.visibleFrame;
  // AppKit measures from the bottom of the first screen instead.
  var firstScreenHeight = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
  return {
    ok: true,
    x: Math.round(visible.origin.x),
    y: Math.round(firstScreenHeight - visible.origin.y - visible.size.height),
    width: Math.round(visible.size.width),
    height: Math.round(visible.size.height),
  };
}

// Moves and sizes windows. request.items: [{ handle, bounds }].
function arrangeWindows(request) {
  var running = runningApp(request.appPath);
  var outcomes = request.items.map(function (item) {
    var win = windowFor(request, running, item.handle);
    if (!win) return "gone";
    if (isMinimized(win)) {
      try { win.miniaturized = false; } catch (e) {
        try { win.minimized = false; } catch (e2) {}
      }
    }
    win.bounds = item.bounds;
    return "done";
  });
  return { ok: true, outcomes: outcomes };
}

// The two permissions that can be looked up without asking for them.
function checkPermissions() {
  var accessibility = null;
  try {
    ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
    accessibility = !!$.AXIsProcessTrusted();
  } catch (error) {}
  return { ok: true, screenRecording: mayCapture(), accessibility: accessibility };
}

// Whether the launcher may control one browser. There is no way to look this
// up quietly: the first time, macOS answers by asking the person.
function checkControl(request) {
  var pid = pidOf(request.appPath);
  if (pid === 0) return { ok: true, running: false };
  // Safari opens a window when a script speaks to it while it has none.
  // Not worth it just to look something up.
  if (onScreenWindows(pid).length === 0) return { ok: true, running: true, noWindows: true };
  Application(request.appPath).windows.length;
  return { ok: true, running: true };
}

// The browser's process and start time, without talking to the browser.
function runningInfo(request) {
  var app = runningApp(request.appPath);
  return { ok: true, pid: app.pid, startedAt: app.startedAt };
}

// Quits a browser if it is still on the run given, without talking to it
// through scripting (for browsers that can't be scripted).
function quitRun(request) {
  var running = runningApp(request.appPath);
  if (running.pid === 0 || running.pid !== request.pid || running.startedAt !== request.startedAt) {
    return { ok: true, quit: false };
  }
  var gone = function () { return pidOf(request.appPath) === 0; };
  var quit = false;
  for (var asked = 0; asked < 2 && !quit; asked++) {
    var copy = $.NSRunningApplication.runningApplicationWithProcessIdentifier(running.pid);
    if (!copy.isNil()) copy.terminate;
    quit = waitUntil(gone, 4) === true;
  }
  return { ok: true, quit: quit };
}

var ACTIONS = {
  "running-info": runningInfo,
  "quit-run": quitRun,
  "navigate-windows": navigateWindows,
  "reload-windows": reloadWindows,
  "window-bounds": boundsOfWindows,
  "screen-area": screenArea,
  "arrange-windows": arrangeWindows,
  "check-permissions": checkPermissions,
  "check-control": checkControl,
  "open-chromium": openChromium,
  "open-safari": openSafari,
  "list-windows": listWindows,
  "await-settled-windows": awaitSettledWindows,
  "await-new-windows": awaitNewWindows,
  "close-windows": closeWindows,
  "describe-windows": describeWindows,
  "focus-window": focusWindow,
};

function run(argv) {
  var request = JSON.parse(argv[0]);
  try {
    return JSON.stringify(ACTIONS[request.action](request));
  } catch (error) {
    return JSON.stringify({
      ok: false,
      code: typeof error.errorNumber === "number" ? error.errorNumber : null,
      message: String(error.message || error),
    });
  }
}
`;

type Failure = {
  ok: false;
  code: number | null;
  message: string;
  /** The step that failed needs the macOS Accessibility permission. */
  needsAccessibility?: boolean;
  /** The browser can't open a private window at all right now. */
  privateUnavailable?: boolean;
};
type Reply<T> = ({ ok: true } & T) | Failure;

async function script<T>(request: Record<string, unknown>): Promise<Reply<T>> {
  try {
    const { stdout } = await run(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", SCRIPT, JSON.stringify(request)],
      { timeout: SCRIPT_TIMEOUT_MS },
    );
    return JSON.parse(stdout) as Reply<T>;
  } catch (error) {
    // Killed by the timeout: almost always the permission prompt going
    // unanswered, which is the same situation as a refusal.
    const timedOut =
      typeof error === "object" &&
      error !== null &&
      "killed" in error &&
      error.killed === true;
    // The error's own message repeats the whole command, script and all, so
    // say what happened in a line instead, with what osascript printed.
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String(error.stderr).trim()
        : "";
    return {
      ok: false,
      code: timedOut ? NOT_ALLOWED : null,
      message: timedOut
        ? "No answer from the browser in time. macOS may be waiting for you to allow the control prompt."
        : stderr || "The browser couldn't be scripted.",
    };
  }
}

export type TrackedOpen =
  /**
   * `startedBrowser`: the browser wasn't running and was launched for this.
   * `startWindows`: then, the windows it put up by itself.
   */
  | {
      opened: true;
      handle: WindowHandle;
      startedBrowser: boolean;
      startWindows?: (string | number)[];
    }
  /** The window is open, but we couldn't tell which one it is. */
  | { opened: true; handle: null; detail: string }
  /** Nothing was opened this way. */
  | {
      opened: false;
      /** macOS hasn't allowed the launcher to control this browser. */
      notAllowed: boolean;
      /** The Accessibility permission is what's missing. */
      needsAccessibility: boolean;
      /**
       * The browser answered a request for a private window with a normal
       * one. Don't try another way: it would end the same.
       */
      privateUnavailable: boolean;
      detail: string;
    };

function refused(failure: Failure): TrackedOpen {
  return {
    opened: false,
    notAllowed: failure.code === NOT_ALLOWED,
    needsAccessibility: failure.needsAccessibility === true,
    privateUnavailable: failure.privateUnavailable === true,
    detail: failure.message,
  };
}

/**
 * For browsers that are told what to do on their command line (Firefox).
 * `start` launches the browser with nothing to open. `newWindow` must make
 * exactly one new window appear. `load`, when given, then puts the page into
 * that window.
 */
export type CommandLineSteps = {
  start: () => Promise<void>;
  newWindow: () => Promise<void>;
  load?: () => Promise<void>;
};

type WindowList = { pid: number; startedAt: number; ids: number[] };

async function openByWatchingWindows(
  appPath: string,
  steps: CommandLineSteps,
): Promise<TrackedOpen> {
  let before = await script<WindowList>({ action: "list-windows", appPath });
  if (!before.ok) return refused(before);

  let unsettled: string | null = null;
  const startedBrowser = before.pid === 0;
  if (startedBrowser) {
    // Not running. Started with a page to open, it could put that page in
    // the same window as tabs it restores, and closing "our" window would
    // then close those too. So start it bare, let it bring back whatever it
    // wants, and only then add a window that is ours alone.
    await steps.start();
    before = await script<WindowList>({
      action: "await-settled-windows",
      appPath,
      seconds: 25,
    });
    if (!before.ok) unsettled = before.message;
  }

  await steps.newWindow();
  const after = before.ok
    ? await script<WindowList>({
        action: "await-new-windows",
        appPath,
        known: before.ids,
        seconds: 12,
      })
    : null;
  await steps.load?.();

  // Exactly one new window is ours. None, or several at once, and we can't
  // say which one is, so we don't claim any.
  if (after?.ok && after.ids.length === 1) {
    const ours = after.ids[0];
    // Loading the page in a second step (private windows) can leave a
    // window of its own behind in some Firefox-based browsers. Whatever
    // appears in the moments after is ours too, and goes when ours does.
    let companions: (string | number)[] | undefined;
    if (steps.load && before.ok) {
      const extra = await script<WindowList>({
        action: "await-new-windows",
        appPath,
        known: [...before.ids, ours],
        seconds: 1.5,
      });
      if (extra.ok && extra.ids.length > 0) companions = extra.ids;
    }
    return {
      opened: true,
      startedBrowser,
      startWindows: startedBrowser && before.ok ? before.ids : undefined,
      handle: {
        windowId: ours,
        pid: after.pid,
        startedAt: after.startedAt,
        // Firefox uses the window server's number as the window's id.
        screenId: ours,
        ...(companions ? { companions } : {}),
      },
    };
  }
  return {
    opened: true,
    handle: null,
    detail:
      unsettled ??
      (after?.ok
        ? `Expected one new window, found ${after.ids.length}.`
        : (after?.message ?? "The browser's windows couldn't be listed.")),
  };
}

/**
 * Opens `url` in a window of its own and returns a handle that
 * closeTrackedWindows accepts later. `commandLine` is only used for the
 * "firefox" kind.
 */
export async function openTrackedWindow(options: {
  kind: ScriptingKind;
  appPath: string;
  url: string;
  private: boolean;
  commandLine: CommandLineSteps;
}): Promise<TrackedOpen> {
  const { kind, appPath, url } = options;

  if (kind === "firefox") {
    return openByWatchingWindows(appPath, options.commandLine);
  }

  // A browser that isn't running is started here, before the script talks to
  // it. A script that starts the browser itself can be left holding a dead
  // connection (Orion does this), and only from here can a Chrome-family
  // browser be given switches.
  let justStarted = false;
  if (!(await isRunning(appPath))) {
    justStarted = true;
    const switches = kind === "chromium" ? ["--args", ...QUIET_START] : [];
    // -g: don't bring it forward yet; the script does that with our window.
    await run("/usr/bin/open", ["-g", "-a", appPath, ...switches], {
      timeout: 15_000,
    }).catch(() => undefined); // The script starts it plainly if this didn't.
    for (let tries = 0; tries < 50 && !(await isRunning(appPath)); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // Up, but give it a moment before the first question.
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }

  const reply = await script<
    | (WindowHandle & {
        startedBrowser?: boolean;
        startWindows?: (string | number)[];
      })
    | { windowId?: undefined; unidentified: string }
  >({
    action: kind === "safari" ? "open-safari" : "open-chromium",
    kind,
    appPath,
    url,
    private: options.private,
    justStarted,
  });
  if (!reply.ok) return refused(reply);
  if (reply.windowId === undefined) {
    // The page is open, but the script couldn't say in which window.
    return { opened: true, handle: null, detail: reply.unidentified };
  }
  return {
    opened: true,
    startedBrowser: reply.startedBrowser === true,
    startWindows: reply.startWindows,
    handle: {
      windowId: reply.windowId,
      pid: reply.pid,
      startedAt: reply.startedAt,
      screenId: reply.screenId ?? null,
    },
  };
}

/** A browser's process and when it started; pid 0 when it isn't running. */
export async function runningInfo(
  appPath: string,
): Promise<{ pid: number; startedAt: number } | null> {
  const reply = await script<{ pid: number; startedAt: number }>({
    action: "running-info",
    appPath,
  });
  return reply.ok ? { pid: reply.pid, startedAt: reply.startedAt } : null;
}

/**
 * Quits a browser if it is still on the given run, without scripting it
 * (for browsers that can't be scripted). Resolves to whether it quit.
 */
export async function quitRun(
  appPath: string,
  run: { pid: number; startedAt: number },
): Promise<boolean> {
  const reply = await script<{ quit: boolean }>({
    action: "quit-run",
    appPath,
    pid: run.pid,
    startedAt: run.startedAt,
  });
  return reply.ok && reply.quit;
}

/** "stuck": asked to close, but stayed open. */
export type ClosedHow = "closed" | "gone" | "stuck";

export type CloseOutcome =
  /**
   * `outcomes`: one entry per handle, in the order they were given.
   * `quit`: the browser was left empty and was quit as well.
   */
  | { ok: true; outcomes: ClosedHow[]; quit: boolean }
  | { ok: false; notAllowed: boolean; detail: string };

/**
 * Closes the windows behind `handles`, skipping any that no longer exist.
 * `quitRuns` are runs of the browser that the launcher itself started: if
 * the browser is still on one of them and ends up with no windows at all,
 * it is quit too.
 */
export async function closeTrackedWindows(
  kind: ScriptingKind,
  appPath: string,
  handles: readonly WindowHandle[],
  quitRuns: readonly {
    pid: number;
    startedAt: number;
    startWindows?: (string | number)[];
  }[] = [],
): Promise<CloseOutcome> {
  const reply = await script<{ outcomes: ClosedHow[]; quit?: boolean }>({
    action: "close-windows",
    kind,
    appPath,
    handles,
    quitRuns,
  });
  if (!reply.ok) {
    return {
      ok: false,
      notAllowed: reply.code === NOT_ALLOWED,
      detail: reply.message,
    };
  }
  return { ok: true, outcomes: reply.outcomes, quit: reply.quit === true };
}

/** What one tracked window is showing; `open: false` once it is gone. */
export type WindowState = {
  open: boolean;
  title?: string;
  url?: string;
  /** Completely covered by other windows, so the browser may not be drawing it. */
  hidden?: boolean;
};

export type DescribeOutcome =
  /** `mayCapture`: pictures of windows are allowed (null if unknown). */
  | { ok: true; windows: WindowState[]; mayCapture: boolean | null }
  | { ok: false; notAllowed: boolean; detail: string };

/**
 * Looks at the windows behind `handles` and says, in the same order, whether
 * each is still open and what it is showing.
 */
export async function describeTrackedWindows(
  kind: ScriptingKind,
  appPath: string,
  handles: readonly WindowHandle[],
): Promise<DescribeOutcome> {
  const reply = await script<{
    windows: WindowState[];
    mayCapture: boolean | null;
  }>({
    action: "describe-windows",
    kind,
    appPath,
    handles,
  });
  if (!reply.ok) {
    return {
      ok: false,
      notAllowed: reply.code === NOT_ALLOWED,
      detail: reply.message,
    };
  }
  return { ok: true, windows: reply.windows, mayCapture: reply.mayCapture };
}

export type FocusOutcome =
  /** `inFront`: the window is now ahead of the browser's other windows. */
  | { ok: true; gone: boolean; inFront: boolean }
  | { ok: false; notAllowed: boolean; detail: string };

/** Brings the window behind `handle` to the front. */
export async function focusTrackedWindow(
  kind: ScriptingKind,
  appPath: string,
  handle: WindowHandle,
): Promise<FocusOutcome> {
  const reply = await script<{ gone: boolean; inFront?: boolean }>({
    action: "focus-window",
    kind,
    appPath,
    handle,
  });
  if (!reply.ok) {
    return {
      ok: false,
      notAllowed: reply.code === NOT_ALLOWED,
      detail: reply.message,
    };
  }
  return { ok: true, gone: reply.gone, inFront: reply.inFront === true };
}

/** What happened to one window when it was asked to do something. */
export type ActedHow = "done" | "gone" | "unsupported";

export type ActOutcome =
  /** One entry per handle, in the order they were given. */
  | { ok: true; outcomes: ActedHow[] }
  | {
      ok: false;
      notAllowed: boolean;
      needsAccessibility: boolean;
      detail: string;
    };

function acted(reply: Reply<{ outcomes: ActedHow[] }>): ActOutcome {
  if (reply.ok) return { ok: true, outcomes: reply.outcomes };
  return {
    ok: false,
    notAllowed: reply.code === NOT_ALLOWED,
    needsAccessibility: reply.needsAccessibility === true,
    detail: reply.message,
  };
}

/** Sends windows to a new address. Firefox answers "unsupported". */
export async function navigateTrackedWindows(
  kind: ScriptingKind,
  appPath: string,
  handles: readonly WindowHandle[],
  url: string,
): Promise<ActOutcome> {
  return acted(
    await script({ action: "navigate-windows", kind, appPath, handles, url }),
  );
}

/** Reloads the page in each window. */
export async function reloadTrackedWindows(
  kind: ScriptingKind,
  appPath: string,
  handles: readonly WindowHandle[],
): Promise<ActOutcome> {
  return acted(
    await script({ action: "reload-windows", kind, appPath, handles }),
  );
}

export type ScreenRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** The part of the main screen that windows may use. */
export async function usableScreenArea(): Promise<ScreenRect | null> {
  const reply = await script<ScreenRect>({ action: "screen-area" });
  if (!reply.ok) return null;
  return { x: reply.x, y: reply.y, width: reply.width, height: reply.height };
}

/** Moves and sizes windows. */
export async function arrangeTrackedWindows(
  kind: ScriptingKind,
  appPath: string,
  items: readonly { handle: WindowHandle; bounds: ScreenRect }[],
): Promise<ActOutcome> {
  return acted(
    await script({ action: "arrange-windows", kind, appPath, items }),
  );
}

/** The permissions that can be looked up without asking for them. */
export async function checkPermissions(): Promise<{
  screenRecording: boolean | null;
  accessibility: boolean | null;
}> {
  const reply = await script<{
    screenRecording: boolean | null;
    accessibility: boolean | null;
  }>({ action: "check-permissions" });
  if (!reply.ok) return { screenRecording: null, accessibility: null };
  return {
    screenRecording: reply.screenRecording,
    accessibility: reply.accessibility,
  };
}

/**
 * Whether the launcher may control one browser. The first time, macOS
 * answers this by asking the person, and the check waits for their answer.
 */
export async function checkControl(
  appPath: string,
): Promise<"allowed" | "refused" | "not-running" | "no-windows" | "unknown"> {
  const reply = await script<{ running: boolean; noWindows?: boolean }>({
    action: "check-control",
    appPath,
  });
  if (reply.ok) {
    if (!reply.running) return "not-running";
    return reply.noWindows ? "no-windows" : "allowed";
  }
  return reply.code === NOT_ALLOWED ? "refused" : "unknown";
}

/** Where each window is on the screen; null for one that is gone. */
export async function boundsOfTrackedWindows(
  kind: ScriptingKind,
  appPath: string,
  handles: readonly WindowHandle[],
): Promise<(ScreenRect | null)[]> {
  const reply = await script<{ bounds: (ScreenRect | null)[] }>({
    action: "window-bounds",
    kind,
    appPath,
    handles,
  });
  return reply.ok ? reply.bounds : handles.map(() => null);
}
