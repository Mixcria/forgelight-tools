# renderdoc-extract.py — pull the values a disassembly cannot give, out of a capture.
#
# Runs HEADLESS against the standalone replay API, so it needs no UI interaction:
#
#   "C:\Program Files\RenderDoc\qrenderdoc.exe" --python path/to/renderdoc-extract.py
#
# The capture path is read from RDC_CAPTURE, or defaults to the newest .rdc in
# RenderDoc's temp folder. Output goes to $FORGELIGHT_DATA/_reports/ (see
# paths.js for what that variable means); override it with RDC_OUT.
#
# ---------------------------------------------------------------------------
# WHY. The .dx11efb disassembly gives the ARITHMETIC. Only a capture gives the
# VALUES, and three open questions in noh1z1 turn on values:
#
#   1. THE OVERLAY COLOUR SPACE. The grunge overlays bind sRGB in Unity; the
#      shader's own default is linearGrey, i.e. linear. Both were measured and
#      the result refused to decide - sRGB closer on luma, linear closer on
#      saturation. The DXGI format the original binds them with ends it: a
#      _SRGB suffix means sRGB, its absence means linear.
#
#   2. FOV. UserOptions.ini says VerticalFOV=72 and the camera boom is derived
#      from it. The projection matrix in a constant buffer is ground truth.
#
#   3. SLOT -> TEXTURE, confirming the semantic table from data rather than from
#      hash correspondence.
#
# Written defensively: RenderDoc renamed drawcalls to actions around 1.14 and
# moved OpenCapture's return shape, so every such call is probed rather than
# assumed. Any failure prints a traceback instead of dying quietly.

import json, os, sys, glob, traceback

# Mirrors paths.js: FORGELIGHT_DATA is the extraction output root, defaulting
# to ./data beside this script. RDC_OUT overrides the whole path.
_DATA = os.environ.get('FORGELIGHT_DATA') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')
OUT = os.environ.get('RDC_OUT') or os.path.join(_DATA, '_reports', 'renderdoc-extract.json')
TEMP = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Temp', 'RenderDoc')


def newest_capture():
    p = os.environ.get('RDC_CAPTURE')
    if p and os.path.exists(p):
        return p
    caps = sorted(glob.glob(os.path.join(TEMP, '*.rdc')), key=os.path.getmtime)
    if not caps:
        raise RuntimeError('no .rdc found in %s and RDC_CAPTURE unset' % TEMP)
    return caps[-1]


def open_controller(rd, path):
    cap = rd.OpenCaptureFile()

    res = cap.OpenFile(path, '', None)
    if hasattr(res, 'OK') and not res.OK():
        raise RuntimeError('OpenFile failed: %s' % str(res))

    if not cap.LocalReplaySupport():
        raise RuntimeError('this build cannot replay that capture locally')

    out = cap.OpenCapture(rd.ReplayOptions(), None)
    # Older builds return (status, controller); newer return a result object.
    if isinstance(out, tuple):
        status, controller = out[0], out[1]
    else:
        status, controller = out, getattr(out, 'controller', None)
    if controller is None:
        raise RuntimeError('OpenCapture gave no controller: %s' % str(status))
    return cap, controller


def flat_actions(controller):
    root = None
    for attr in ('GetRootActions', 'GetDrawcalls', 'GetRootDrawcalls'):
        if hasattr(controller, attr):
            root = getattr(controller, attr)()
            break
    if root is None:
        raise RuntimeError('no GetRootActions/GetDrawcalls on the controller')

    out = []

    def walk(nodes):
        for n in nodes:
            out.append(n)
            kids = getattr(n, 'children', None)
            if kids:
                walk(kids)

    walk(root)
    return out


def main():
    import renderdoc as rd

    path = newest_capture()
    print('capture:', path)

    rd.InitialiseReplay(rd.GlobalEnvironment(), [])
    cap = controller = None
    try:
        cap, controller = open_controller(rd, path)

        textures = {t.resourceId: t for t in controller.GetTextures()}
        resources = {r.resourceId: r for r in controller.GetResources()}

        def name_of(rid):
            r = resources.get(rid)
            return getattr(r, 'name', None) or str(rid)

        actions = [a for a in flat_actions(controller)
                   if getattr(a, 'numIndices', 0) > 0]
        print('draws:', len(actions))

        # SAMPLE BY WHAT IS BOUND, NOT BY SIZE. The first run picked the twelve
        # heaviest draws and eleven came back with no pixel textures at all -
        # because the heaviest draws in this frame are the SHADOW passes, which
        # are depth-only and bind nothing to the pixel stage.
        #
        # The second run sampled evenly forward and filled its budget on TERRAIN
        # (detailBlendTextureN / specTextureN) before reaching any structure. The
        # opaque world is drawn after it, so walk BACKWARDS and prefer draws
        # whose shader uses the g_*Texture convention - SuperStructure, Structure
        # and TwoSided all do, and the terrain shader does not.
        picks = list(range(len(actions) - 1, -1, -1))
        WANT_ANY = ('g_BaseDiffuseTexture', 'g_LookupTexture', 'g_TilingOverlayTexture', 'g_colorTexture', 'g_BumpTexture')

        report = {
            'capture': os.path.basename(path),
            'drawCount': len(actions),
            'sampled': len(picks),
            'draws': [],
            'srgbTextures': [],
            'linearTextures': [],
        }

        seen = {}

        for i in picks:
            a = actions[i]
            eid = int(getattr(a, 'eventId', 0))
            controller.SetFrameEvent(eid, True)   # force: a lazy update leaves stale state
            state = controller.GetPipelineState()

            # The shader's own resource NAMES, which is what turns a slot number
            # into g_TilingOverlayTexture. Without these the format tells us the
            # colour space but not which input it belongs to.
            refl_names = {}
            try:
                refl = state.GetShaderReflection(rd.ShaderStage.Pixel)
                for r in (getattr(refl, 'readOnlyResources', None) or []):
                    bind = getattr(r, 'fixedBindNumber', None)
                    if bind is None:
                        bind = getattr(r, 'bindPoint', None)
                    if bind is not None:
                        refl_names[int(bind)] = str(getattr(r, 'name', ''))
            except Exception:
                pass

            entry = {'eventId': eid,
                     'numIndices': int(getattr(a, 'numIndices', 0)),
                     'textures': []}

            def add(slot, rid):
                t = textures.get(rid)
                if t is None:
                    return False
                fmt = t.format.Name() if hasattr(t.format, 'Name') else str(t.format)
                nm = name_of(rid)
                hlsl = refl_names.get(slot, '')
                entry['textures'].append(
                    {'slot': slot, 'hlsl': hlsl, 'name': nm, 'format': fmt,
                     'width': int(t.width), 'height': int(t.height)})
                if hlsl:
                    seen[hlsl] = fmt
                return True

            def rid_of(obj):
                """The resource id field moved between versions."""
                for attr in ('resource', 'resourceResourceId', 'resourceId'):
                    v = getattr(obj, attr, None)
                    if v is not None:
                        return v
                d = getattr(obj, 'descriptor', None)
                if d is not None:
                    return rid_of(d)
                return None

            tried = []

            # 1. The D3D11 state directly. Unambiguous for a D3D11 capture, and
            #    stable across the descriptor rework in 1.3x.
            try:
                d3d = controller.GetD3D11PipelineState()
                srvs = getattr(getattr(d3d, 'pixelShader', None), 'srvs', None) or []
                for slot, s in enumerate(srvs):
                    r = rid_of(s)
                    if r is not None:
                        add(slot, r)
                tried.append('d3d11.pixelShader.srvs=%d' % len(srvs))
            except Exception as e:
                tried.append('d3d11:' + repr(e)[:60])

            # 2. The abstract state, for builds where the above is empty.
            if not entry['textures']:
                for call in (lambda: state.GetReadOnlyResources(rd.ShaderStage.Pixel, False),
                             lambda: state.GetReadOnlyResources(rd.ShaderStage.Pixel)):
                    try:
                        res = call()
                        for slot, bind in enumerate(res):
                            r = rid_of(bind)
                            if r is not None and add(slot, r):
                                continue
                            for sub in (getattr(bind, 'resources', None) or []):
                                rr = rid_of(sub)
                                if rr is not None:
                                    add(slot, rr)
                        tried.append('abstract=%d' % len(res))
                        if entry['textures']:
                            break
                    except Exception as e:
                        tried.append('abstract:' + repr(e)[:60])

            entry['probe'] = tried

            # Keep only draws on a g_*Texture shader - the structure family.
            # Depth and shadow passes bind nothing at all, and terrain binds
            # under a different naming convention; neither is what this is for.
            if any(t['hlsl'] in WANT_ANY for t in entry['textures']):
                report['draws'].append(entry)
                if len(report['draws']) >= 10:
                    break

        for nm, fmt in sorted(seen.items()):
            (report['srgbTextures'] if 'SRGB' in fmt.upper()
             else report['linearTextures']).append({'name': nm, 'format': fmt})

        os.makedirs(os.path.dirname(OUT), exist_ok=True)
        with open(OUT, 'w', encoding='utf-8') as f:
            json.dump(report, f, indent=2)

        print('wrote', OUT)
        print('')
        print('sRGB-bound textures:', len(report['srgbTextures']))
        for t in report['srgbTextures'][:20]:
            print('   ', t['name'], '->', t['format'])
        print('linear-bound textures:', len(report['linearTextures']))
        for t in report['linearTextures'][:20]:
            print('   ', t['name'], '->', t['format'])

    finally:
        try:
            if controller is not None:
                controller.Shutdown()
        except Exception:
            pass
        try:
            if cap is not None:
                cap.Shutdown()
        except Exception:
            pass
        rd.ShutdownReplay()


try:
    main()
except Exception:
    traceback.print_exc()
