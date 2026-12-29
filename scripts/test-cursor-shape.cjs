const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const vm = require('node:vm');

function loadTs(relPath) {
  const fullPath = path.join(__dirname, '..', relPath);
  const src = fs.readFileSync(fullPath, 'utf8')
    .replace(/^import .*\r?\n/gm, '')
    .replace(/^export /gm, '');
  const code = stripTypeScriptTypes(src) + `
  ({
    winCursorToPointerStyle,
    isValidCursorShape,
    cursorMatchesScreen,
    mobileCursorLayout,
    mobileFallbackCursor,
    pcCustomCursorSize,
    PC_MAC_CURSOR_MAX_LOGICAL_EDGE,
    shouldApplyPcCursor,
  });`;
  return vm.runInNewContext(code);
}

const model = loadTs('entry/src/main/ets/pages/RemoteCursorModel.ts');

test('maps Win32 IDC_* cursor types to HarmonyOS PointerStyle values', () => {
  assert.equal(model.winCursorToPointerStyle(32512), 0);  // IDC_ARROW -> DEFAULT
  assert.equal(model.winCursorToPointerStyle(32513), 26); // IDC_IBEAM -> TEXT_CURSOR
  assert.equal(model.winCursorToPointerStyle(32514), 42); // IDC_WAIT -> LOADING
  assert.equal(model.winCursorToPointerStyle(32515), 13); // IDC_CROSS -> CROSS
  assert.equal(model.winCursorToPointerStyle(32642), 12); // IDC_SIZENWSE
  assert.equal(model.winCursorToPointerStyle(32643), 11); // IDC_SIZENESW
  assert.equal(model.winCursorToPointerStyle(32644), 22); // IDC_SIZEWE
  assert.equal(model.winCursorToPointerStyle(32645), 23); // IDC_SIZENS
  assert.equal(model.winCursorToPointerStyle(32646), 21); // IDC_SIZEALL
  assert.equal(model.winCursorToPointerStyle(32648), 15); // IDC_NO
  assert.equal(model.winCursorToPointerStyle(32649), 19); // IDC_HAND
  assert.equal(model.winCursorToPointerStyle(32650), 43); // IDC_APPSTARTING
  assert.equal(model.winCursorToPointerStyle(32651), 20); // IDC_HELP
  assert.equal(model.winCursorToPointerStyle(99999), 0);  // unknown -> DEFAULT
});

test('validates cursor shapes with PNG or non-zero cursorType', () => {
  assert.equal(model.isValidCursorShape(undefined), false);
  assert.equal(model.isValidCursorShape({
    revision: 1, hash: 'abcd', cursorType: 0, width: 32, height: 32, hotX: 0, hotY: 0,
  }), false);
  assert.equal(model.isValidCursorShape({
    revision: 1, hash: 'abcd', cursorType: 32513, width: 0, height: 0, hotX: 0, hotY: 0,
  }), true);
  assert.equal(model.isValidCursorShape({
    revision: 2, hash: 'ef01', cursorType: 32512, width: 32, height: 32, hotX: 9, hotY: 9, pngBase64: 'iVBORw0KGgo=',
  }), true);
});

test('Mac Retina overlay applies each video scale to the logical size and hotspot', () => {
  const shape = { revision:1, hash:'mac', cursorType:0, width:16, height:12, hotX:3, hotY:4,
    scaleX:2, scaleY:1.5, pngBase64:'AAA=' };
  const layout = model.mobileCursorLayout(shape, 1, undefined, 0.75);
  assert.deepEqual([layout.widthVp,layout.heightVp,layout.hotXvp,layout.hotYvp], [24,13.5,4.5,4.5]);
  const fallback=model.mobileCursorLayout({...shape,scaleX:undefined,scaleY:undefined},1,undefined,1);
  for(const bad of [0,undefined,Infinity,NaN,-1,17,1e-310]){
    const both=model.mobileCursorLayout({...shape,scaleX:bad,scaleY:bad},1,undefined,1);
    assert.deepEqual(both,fallback);
    assert.ok([both.widthVp,both.heightVp,both.hotXvp,both.hotYvp].every(Number.isFinite));
    const defaults=model.mobileCursorLayout({...shape,scaleX:bad,scaleY:bad,hotX:NaN,hotY:Infinity},1,undefined,1);
    assert.deepEqual([defaults.hotXvp,defaults.hotYvp],[0,0]);
    assert.deepEqual(model.mobileCursorLayout({...shape,scaleX:bad},1,undefined,1),fallback);
    assert.deepEqual(model.mobileCursorLayout({...shape,scaleY:bad},1,undefined,1),fallback);
  }
});

test('phone Mac cursors stay readable at fit and 3x, with exact non-central hotspots', () => {
  const base = { revision: 2, hash: 'retina', cursorType: 0, screenId: 7, pngBase64: 'AAA=' };
  for (const [w, h] of [[3024, 1964], [2880, 1800]]) {
    for (const zoom of [1, 3]) {
      const videoScale = Math.min(390 / w, 844 / h) * zoom;
      for (const [width, height] of [[32, 32], [16, 19], [21, 32], [128, 85]]) {
        const shape = { ...base, width, height, hotX: 5, hotY: 7 };
        for (const [sx, sy] of [[1, 1], [2, 2], [2, 1.5], [0.75, 1.25], [undefined, undefined]]) {
          const layout = model.mobileCursorLayout({ ...shape, scaleX: sx, scaleY: sy }, 1, 7, videoScale, true);
          const px = width * (sx ?? 1), py = height * (sy ?? 1);
          const longest = Math.min(32, Math.max(24, Math.max(px, py) * videoScale));
          assert.ok(Math.abs(Math.max(layout.widthVp, layout.heightVp) - longest) < 1e-10);
          assert.ok(Math.abs(layout.widthVp / layout.heightVp - px / py) < 1e-10);
          const x = 195 + 23 + (0.46 - 0.5) * w * videoScale;
          const y = 422 - 31 + (0.57 - 0.5) * h * videoScale;
          assert.ok(Math.abs(x - layout.hotXvp + 5 / width * layout.widthVp - x) < 1e-10);
          assert.ok(Math.abs(y - layout.hotYvp + 7 / height * layout.heightVp - y) < 1e-10);
        }
        const fallback = model.mobileCursorLayout(shape, 1, 7, videoScale, true);
        for (const bad of [0, NaN, Infinity, 1e-310, -1, 17, undefined]) {
          for (const [scaleX, scaleY] of [[2, bad], [bad, 2], [bad, bad]]) {
            assert.deepEqual(model.mobileCursorLayout({ ...shape, scaleX, scaleY }, 1, 7, videoScale, true), fallback);
          }
        }
        assert.equal(model.mobileCursorLayout(shape, 1, 0, videoScale, true), undefined);
      }
    }
  }
});

test('Mac sizing respects the user preference, image fallback and final cap without changing other targets', () => {
  const shape = { revision: 1, hash: 'a', cursorType: 0, width: 32, height: 32, hotX: 3, hotY: 5, pngBase64: 'AAA=' };
  const fit = 390 / 3024;
  for (const [size, edge] of [[0.8, 19.2], [1, 24], [1.4, 32], [NaN, 24]]) {
    assert.ok(Math.abs(model.mobileCursorLayout(shape, size, 0, fit, true).widthVp - edge) < 1e-10);
    assert.equal(model.mobileFallbackCursor(size, fit, true).heightVp, edge);
  }
  assert.equal(model.mobileFallbackCursor(1, 2, true).heightVp, 32);
  assert.equal(model.mobileCursorLayout(shape, 1, 0, fit, false).widthVp, 12);
  assert.equal(model.mobileFallbackCursor(1, fit, false).heightVp, 9.4);
});

test('scales mobile cursor bitmaps with the displayed video and keeps hotspot aligned', () => {
  const ibeam = {
    revision: 1, hash: 'h1', cursorType: 32513, width: 32, height: 32, hotX: 8, hotY: 9, pngBase64: 'AAA=',
  };
  // videoScale 0.5: a 640vp-wide phone showing a 1280px frame.
  const layout1 = model.mobileCursorLayout(ibeam, 1.0, 0, 0.5);
  assert.equal(layout1.widthVp, 16);
  assert.equal(layout1.heightVp, 16);
  assert.equal(layout1.hotXvp, 4);
  assert.equal(layout1.hotYvp, 4.5);
  assert.equal(layout1.dataUri, 'data:image/png;base64,AAA=');

  const layoutZoom = model.mobileCursorLayout(ibeam, 1.25, 0, 0.5);
  assert.equal(layoutZoom.widthVp, 20);
  assert.equal(layoutZoom.hotXvp, 5);
  assert.equal(layoutZoom.hotYvp, 5.6);

  const layouts = [32, 48, 64, 96].map((size) => {
    const shape = {
      revision: 2, hash: 's' + size, cursorType: 0, width: size, height: size,
      hotX: size / 2, hotY: size / 4, pngBase64: 'BBB=',
    };
    return model.mobileCursorLayout(shape, 1.0, 0, 0.5);
  });
  assert.deepEqual(layouts.map((item) => item.widthVp), [16, 24, 32, 32]);
  assert.deepEqual(layouts.map((item) => item.hotXvp), [8, 12, 16, 16]);
  assert.deepEqual(layouts.map((item) => item.hotYvp), [4, 6, 8, 8]);

  // Non-square bitmaps preserve aspect ratio while the longest edge is scaled.
  const wide = {
    revision: 4, hash: 'h4', cursorType: 0, width: 32, height: 24, hotX: 16, hotY: 12, pngBase64: 'DDD=',
  };
  const wideLayout = model.mobileCursorLayout(wide, 1.0, 0, 0.5);
  assert.equal(wideLayout.widthVp, 16);
  assert.equal(wideLayout.heightVp, 12);
  assert.equal(wideLayout.hotXvp, 8);
  assert.equal(wideLayout.hotYvp, 6);

  // Hotspot values are clamped to the bitmap before scaling.
  const clampedHot = {
    revision: 5, hash: 'h5', cursorType: 0, width: 32, height: 32, hotX: 999, hotY: -5, pngBase64: 'EEE=',
  };
  const clampedLayout = model.mobileCursorLayout(clampedHot, 1.0, 0, 0.5);
  assert.equal(clampedLayout.hotXvp, 15.5);
  assert.equal(clampedLayout.hotYvp, 0);

  // Screen mismatch returns undefined
  const otherScreen = {
    revision: 3, hash: 'h3', cursorType: 32512, width: 32, height: 32, hotX: 0, hotY: 0, pngBase64: 'CCC=', screenId: 2,
  };
  assert.equal(model.mobileCursorLayout(otherScreen, 1.0, 1, 0.5), undefined);
  assert.ok(model.mobileCursorLayout(otherScreen, 1.0, 2, 0.5));
});

test('clamps mobile mouseSize and keeps a visible minimum cursor size', () => {
  const arrow = {
    revision: 1, hash: 'm1', cursorType: 32512, width: 32, height: 32, hotX: 0, hotY: 0, pngBase64: 'AAA=',
  };
  const sizes = [0.8, 1.0, 1.4].map((size) => model.mobileCursorLayout(arrow, size, 0, 0.5).widthVp);
  assert.deepEqual(sizes, [12.8, 16, 22.4]);
  assert.equal(model.mobileCursorLayout(arrow, 0.1, 0, 0.5).widthVp, 12.8);
  assert.equal(model.mobileCursorLayout(arrow, 3, 0, 0.5).widthVp, 22.4);
  assert.equal(model.mobileCursorLayout(arrow, Number.NaN, 0, 0.5).widthVp, 16);

  // On a very high-resolution desktop the proportional result is clamped up to 12vp.
  const tiny = model.mobileCursorLayout(arrow, 1.0, 0, 0.1);
  assert.equal(tiny.widthVp, 12);
  assert.equal(tiny.hotXvp, 0);

  // Missing/invalid videoScale keeps the legacy 1vp-per-pixel behaviour.
  assert.equal(model.mobileCursorLayout(arrow, 1.0, 0).widthVp, 32);
  assert.equal(model.mobileCursorLayout(arrow, 1.0, 0, 0).widthVp, 32);
});

test('sizes the fallback arrow with mouseSize and video scale', () => {
  const landscape = [0.8, 1.0, 1.4].map((size) => model.mobileFallbackCursor(size, 0.5));
  assert.deepEqual(landscape.map((item) => item.widthVp), [6.4, 8, 11.2]);
  assert.deepEqual(landscape.map((item) => item.heightVp), [10, 12.5, 17.5]);

  const phone = model.mobileFallbackCursor(1.0, 1 / 3);
  assert.equal(phone.widthVp, 6);
  assert.equal(phone.heightVp, 9.4);

  const legacy = model.mobileFallbackCursor(1.0);
  assert.equal(legacy.widthVp, 16);
  assert.equal(legacy.heightVp, 25);
  assert.deepEqual(model.mobileFallbackCursor(0.1, 0.5), landscape[0]);
  assert.deepEqual(model.mobileFallbackCursor(9, 0.5), landscape[2]);
});

test('scales PC custom cursor size and hotspot for HiDPI displays within 256px cap', () => {
  const matebook = model.pcCustomCursorSize(32, 32, 8, 9, 1.9);
  assert.equal(matebook.width, 61);
  assert.equal(matebook.height, 61);
  assert.equal(matebook.focusX, 15);
  assert.equal(matebook.focusY, 17);

  const normal = model.pcCustomCursorSize(32, 32, 0, 0, 1.0);
  assert.equal(normal.width, 32);
  assert.equal(normal.height, 32);
  assert.equal(normal.focusX, 0);
  assert.equal(normal.focusY, 0);

  const capped = model.pcCustomCursorSize(128, 128, 64, 32, 3.0);
  assert.equal(capped.width, 256);
  assert.equal(capped.height, 256);
  assert.equal(capped.focusX, 128);
  assert.equal(capped.focusY, 64);
});

test('normalizes PC cursors by the remote screen DPI so high-DPI captures keep local size', () => {
  // Windows sends a 48px/64px PNG at 150%/200%; 100/currentDpi brings it back to
  // the same ~61px target as a 100% 32px PNG on a 1.9x local display.
  const at150 = model.pcCustomCursorSize(48, 48, 12, 13, 1.9, 150);
  assert.equal(at150.width, 61);
  assert.equal(at150.height, 61);
  assert.equal(at150.focusX, 15);
  assert.equal(at150.focusY, 17);
  const at200 = model.pcCustomCursorSize(64, 64, 16, 16, 1.9, 200);
  assert.equal(at200.width, 61);
  assert.equal(at200.focusX, 15);
  assert.equal(at200.focusY, 15);
  const at125 = model.pcCustomCursorSize(40, 40, 10, 10, 1.9, 125);
  assert.equal(at125.width, 61);
  assert.equal(at125.focusX, 15);

  // 100%, missing and out-of-range DPI keep the legacy local-density behaviour.
  const legacy = model.pcCustomCursorSize(48, 48, 12, 13, 1.9);
  assert.deepEqual(model.pcCustomCursorSize(48, 48, 12, 13, 1.9, 100), legacy);
  assert.deepEqual(model.pcCustomCursorSize(48, 48, 12, 13, 1.9, 40), legacy);
  assert.deepEqual(model.pcCustomCursorSize(48, 48, 12, 13, 1.9, 600), legacy);
  assert.equal(legacy.width, 91);
});

test('caps Mac PC custom cursors with maxLogicalEdge while preserving hotspot ratio and Windows behavior', () => {
  assert.equal(model.PC_MAC_CURSOR_MAX_LOGICAL_EDGE, 48);
  // MateBook Pro S density=1.9: Mac 64x64 and 128x128 cap at 48*1.9=91px.
  const mac64 = model.pcCustomCursorSize(64, 64, 16, 16, 1.9, undefined, model.PC_MAC_CURSOR_MAX_LOGICAL_EDGE);
  assert.deepEqual([mac64.width, mac64.height, mac64.focusX, mac64.focusY], [91, 91, 23, 23]);
  const mac128 = model.pcCustomCursorSize(128, 128, 64, 32, 1.9, undefined, model.PC_MAC_CURSOR_MAX_LOGICAL_EDGE);
  assert.deepEqual([mac128.width, mac128.height, mac128.focusX, mac128.focusY], [91, 91, 46, 23]);
  // Non-square big cursor keeps aspect ratio and scales hotspot proportionally.
  const macWide = model.pcCustomCursorSize(128, 64, 127, 63, 1.9, undefined, model.PC_MAC_CURSOR_MAX_LOGICAL_EDGE);
  assert.equal(macWide.width, 91);
  assert.equal(macWide.height, 46);
  assert.ok(macWide.focusX >= 0 && macWide.focusX < macWide.width);
  assert.ok(macWide.focusY >= 0 && macWide.focusY < macWide.height);
  // Normal 32x32 Mac cursor stays full 61px.
  assert.deepEqual(
    model.pcCustomCursorSize(32, 32, 8, 9, 1.9, undefined, model.PC_MAC_CURSOR_MAX_LOGICAL_EDGE),
    model.pcCustomCursorSize(32, 32, 8, 9, 1.9),
  );
  // Retina fallback with remoteDpi=200 still normalizes 64x64 to 61x61 (not capped at 91).
  const retina200 = model.pcCustomCursorSize(64, 64, 16, 16, 1.9, 200, model.PC_MAC_CURSOR_MAX_LOGICAL_EDGE);
  assert.deepEqual([retina200.width, retina200.height, retina200.focusX, retina200.focusY], [61, 61, 15, 15]);
  // Windows (maxLogicalEdge omitted) remains 100% unchanged.
  assert.equal(model.pcCustomCursorSize(64, 64, 16, 16, 1.9).width, 122);
  assert.equal(model.pcCustomCursorSize(128, 128, 64, 32, 1.9).width, 243);
});

test('gates PC native cursor application strictly', () => {
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, false, false, false, false, true, true), true);
  assert.equal(model.shouldApplyPcCursor(false, true, true, false, false, false, false, false, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, false, true, false, false, false, false, false, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, true, false, false, false, false, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, true, false, false, false, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, true, false, false, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, false, true, false, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, false, false, true, false, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, false, false, false, true, true, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, false, false, false, false, false, true), false);
  assert.equal(model.shouldApplyPcCursor(true, true, true, false, false, false, false, false, false, true, false), false);
});
