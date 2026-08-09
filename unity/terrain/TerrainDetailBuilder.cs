// -----------------------------------------------------------------------------
// DROP-IN. Copy this file to:  Assets/Editor/Zone/TerrainDetailBuilder.cs
//
// Unlike TerrainLayerBuilder, this one has run — twice, and the history is
// worth keeping because both attempts were wrong in instructive ways.
//
// Two versions have run. The first put everything on the mesh path: placement,
// density and scale were right, but 38 of 40 prototypes drew white. The second
// moved most of them to the texture path, which fixed the colour and broke the
// size and the orientation — the zone's scale is a multiplier and the texture
// path reads those fields as metres, so 0.01 m leaf litter went in as 3 m
// upright quads.
//
// The third version split on SHAPE and converted to metres on the texture path
// only. That fixed the ground litter but left every upright plant as a single
// flat quad, visibly edge-on from the side — because Unity's grass path draws
// one fixed-orientation card, not the crossed quads the artists authored.
//
// This version splits on SHAPE **and** UVs: an upright model that has UVs can
// carry its own material, so it goes on the mesh path and keeps its authored
// crossed-quad geometry. Only the uprights with no UVs still billboard, and
// they now billboard toward the camera instead of standing edge-on.
//
// It depends on ZoneMaterialLibrary.cs — the flora albedo semantic 3452395312,
// EnsureBaseColourTexture and ApplyFoliageRendering — which lives only in the
// project.
//
// Run the sample menu item first (2_2, 0_0, 1_0). Unity crashed on all 25.
// -----------------------------------------------------------------------------

using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using UnityEditor;
using UnityEngine;

namespace Noth1z1.EditorTools.Zone
{
    /// <summary>
    /// Imports the generated flora density maps into the terrains' detail layers.
    ///
    /// terrain-flora.js turns the zone's 116 per-eco scatter rules into one
    /// 512x512 density map per detail prototype per terrain — 835 maps over the
    /// 25 terrains. The zone stores no flora positions at all, so these maps are
    /// generated rather than extracted; see FLORA-IMPORT.md beside this file and the
    /// header of terrain-flora.js for what that means and what it assumes.
    ///
    /// ---------------------------------------------------------------------
    /// Memory, which is the reason this is written the way it is
    ///
    /// TerrainData.SetDetailLayer takes int[,] — four bytes a cell. One 512x512
    /// layer is 1 MB, and all 835 alive at once is 876 MB. So exactly one
    /// int[512,512] is allocated, for the whole run, and refilled in place for
    /// every layer of every terrain. Peak transient stays at 1 MB.
    ///
    /// The buffer is never cleared between layers because every cell is
    /// overwritten on every pass. That is only true while the maps are all the
    /// same resolution, which ValidateManifest checks rather than assumes.
    ///
    /// The cost that cannot be avoided is Unity's own detail database: roughly
    /// 219 MB across all 25 terrains, from ~33 prototypes each, resident
    /// whenever they are all loaded. That is a consequence of the prototype
    /// count, not of the resolution.
    ///
    /// ---------------------------------------------------------------------
    /// The maps are read from disk, not imported
    ///
    /// Same decision TerrainSplatBuilder made for the control maps and for the
    /// same two reasons: 36 MB of PNG whose only destination is inside the
    /// .asset files would be committed to the repo forever to hold values stored
    /// twice, and reading the file directly settles the row-order question
    /// instead of leaving it to Unity's bottom-up texture space. So this carries
    /// the same small PNG reader — 8-bit RGBA, non-interlaced, filter 0, which
    /// is what dds2png.js's encodePng writes and nothing else.
    ///
    /// Density is in the RED channel. Alpha is pinned to 255 in every map, so a
    /// reader that reaches for alpha gets a uniform carpet of flora at maximum
    /// density and no error.
    ///
    /// ---------------------------------------------------------------------
    /// What is deliberately NOT done here
    ///
    /// No filtering against the heightmap. Slope and altitude limits were
    /// applied when the maps were generated — 71 constrained prototypes across
    /// the 25 terrains were verified absent everywhere their rules forbid them.
    /// Re-applying them here would be a second, differently-rounded pass over
    /// the same constraint and could only remove flora the generator kept.
    ///
    /// No material construction. ZoneMaterialLibrary owns that: it classifies
    /// each asset's asset.json by semanticHash, which is the authoritative
    /// source, and this asks it for a base-colour texture rather than resolving
    /// one itself. flora.json also carries a `texture` field and it must NOT be
    /// used: it is the raw zone value, and for 10 of the 45 prototypes it is the
    /// placeholder default.dds, which is not in the pack.
    ///
    /// ---------------------------------------------------------------------
    /// Two prototype paths, because DetailPrototype has two
    ///
    /// A prototype is either a MESH rendered with its own material, or a
    /// TEXTURE rendered through Unity's built-in grass shader. The first
    /// import used the mesh path for everything and 38 of 40 prototypes came
    /// out white, for two separate reasons: 32 models have no UVs in their
    /// .obj so ZoneModelLibrary never builds them a material at all, and the
    /// flora albedo semantic was missing from ZoneMaterialLibrary so the
    /// materials that were built had no _BaseMap.
    ///
    /// The texture path sidesteps both — it needs neither UVs nor a material —
    /// and it is the only path on which healthyColor and dryColor do anything.
    /// But it draws an UPRIGHT billboard, and that is a statement about the
    /// plant, not a level of detail. Splitting on vertex count put the leaf
    /// mats, mulch and trash on it and stood them on end: 0.01 m of ground
    /// litter rendered as brown quads up to 3 m tall.
    ///
    /// So the first cut is on shape — see UprightAspectRatio. Nine models stand
    /// up; the other 29 lie flat and get the mesh, where they keep their
    /// orientation.
    ///
    /// The two paths also read the size fields differently — multipliers on the
    /// mesh, metres on the texture — which is the other half of the same bug and
    /// is handled in TryBuildPrototype.
    ///
    /// Most of the flat models have no UVs, so they render untextured grey
    /// until those are recovered. That is a deliberate trade: flat and grey is
    /// closer to right than upright and brown. The run says so per model.
    ///
    /// ---------------------------------------------------------------------
    /// Why upright alone is not enough, and UVs are the second cut
    ///
    /// The texture path does not draw the model. It throws the geometry away and
    /// draws ONE quad carrying the model's texture, so every upright plant became
    /// a single flat plane that thins to a line when seen from the side.
    ///
    /// The authored meshes are not single planes. Clustering their triangles by
    /// plane normal over the nine uprights gives crossed sheets: WheatGrass01 is
    /// 3 vertical planes across 6 triangles, SmallGrass01 2 across 4, the lily
    /// valley flower 10 across 36, the small shrub 3 vertical plus a horizontal
    /// cap. That crossing is exactly what stops a tuft reading as a cardboard
    /// cutout, and the texture path discards it.
    ///
    /// So an upright model goes on the MESH path whenever it has UVs — UVs being
    /// the condition for it having a material to be drawn with at all. Four of
    /// the nine qualify: WheatGrass01, SmallGrass01, the lily valley flower and
    /// the small shrub.
    ///
    /// The cut is on UV presence and NOT on the name containing "grass", for the
    /// same reason a texture's role comes from its semanticHash and never from
    /// its filename. UV presence is the property that decides whether the path
    /// can work; the name merely correlates with it on this corpus. Naming would
    /// also have split the two GrassSprig variants from the two grasses for no
    /// reason a renderer can see.
    ///
    /// The remaining five uprights have no UVs, hence no material, and the mesh
    /// path would draw them grey. They stay on the texture path and take
    /// NoUvUprightRenderMode — see that constant for the Grass/GrassBillboard
    /// comparison.
    ///
    /// Mesh-path flora also needs alpha clipping and double-sided culling, which
    /// URP Lit does not do by default;
    /// ZoneMaterialLibrary.ApplyFoliageRendering applies both. Without it each
    /// leaf card draws as a solid rectangle, because the flora alpha channel is a
    /// hard coverage mask — 68-85% of texels fully transparent across the five
    /// albedo textures the region's flora use.
    ///
    /// ---------------------------------------------------------------------
    /// Assigns to the TerrainData assets, not to the scene
    ///
    /// Same as TerrainLayerBuilder and TerrainSplatBuilder: the 25 terrains
    /// reference their TerrainData by GUID, so writing there reaches all of them
    /// without opening, dirtying or saving a scene.
    /// </summary>
    public static class TerrainDetailBuilder
    {
        /// <summary>Where terrain-flora.js writes.</summary>
        private static string SourceRoot => ForgeLightPaths.Combine("terrain-unity");

        private static string FloraSourceDir => Path.Combine(SourceRoot, "flora");
        private static string FloraManifestPath => Path.Combine(FloraSourceDir, "flora.json");

        /// <summary>Where TerrainGridBuilder wrote the TerrainData assets.</summary>
        private const string DataFolder = "Assets/H1Z1/Terrain";

        /// <summary>
        /// Matches ZoneSpawnerWindow and ZoneCharacterImporter. Flora meshes are
        /// small and near-symmetric so the choice barely shows, but disagreeing
        /// with the props would mirror the two against each other.
        /// </summary>
        private const ZoneHandedness Handedness = ZoneHandedness.SwapXZ;

        /// <summary>
        /// Row order of the density PNGs relative to Unity's detail indexing.
        ///
        /// False, for the same measured reason as TerrainSplatBuilder's constant
        /// of the same name: these maps are box-averaged straight down from the
        /// control maps, so file row 0 is minimum world Z, which is where
        /// Unity's detail[0, x] sits. The two must agree — a flip here alone
        /// would put grass on the far side of every hill from its ground texture.
        /// </summary>
        private const bool FlipVertically = false;

        /// <summary>
        /// Height divided by widest horizontal extent, at or above which a model
        /// is treated as an upright plant.
        ///
        /// Upright-ness is NECESSARY for the texture path but no longer
        /// SUFFICIENT — a model billboards only if it is also UV-less, since an
        /// upright model with UVs keeps its own crossed geometry on the mesh
        /// path. See TryBuildPrototype. What this constant decides is narrower
        /// than it used to be: whether a vertical quad would be an acceptable
        /// stand-in for this model, if one turns out to be needed.
        ///
        /// The test is on SHAPE, not on vertex count, because the two render
        /// paths differ in orientation and not merely in fidelity. Both grass
        /// modes draw a VERTICAL quad. That is right for a grass tuft and wrong
        /// for a leaf mat, and no size correction fixes a ground patch stood on
        /// end.
        ///
        /// At 0.5 the corpus separates cleanly. Nine models are upright — the
        /// grasses, sprigs, wheatgrass, lupine, the forest flower, the lily
        /// flower and the small shrub, ratios 0.79 to 6.07 — and the other 29
        /// are ground litter at 0.02 to 0.43: leaves 0.01 m thick across 0.55 m,
        /// mulch 0.01 m across 0.73 m, trash and rubble 0.01 to 0.05 m.
        ///
        /// An earlier version split on vertex count at 100. That put the leaf
        /// mats and trash on the texture path, where they rendered as upright
        /// brown quads up to 3 m tall.
        /// </summary>
        private const float UprightAspectRatio = 0.5f;

        /// <summary>
        /// The generator already varies placement through the density map and
        /// Unity scatters within a cell, so extra positional noise would only
        /// blur the eco boundaries the maps were built to follow.
        /// </summary>
        private const float NoiseSpread = 0.1f;

        /// <summary>
        /// How the five upright models with no UVs are drawn on the texture path.
        ///
        /// Both modes draw one textured quad per instance and neither draws the
        /// authored mesh; the difference is entirely orientation.
        ///
        ///   Grass           Fixed orientation, waving. Unity picks a rotation
        ///                   per instance and keeps it, so the quad is a real
        ///                   object in the world — it parallaxes as you walk and
        ///                   clumps read as having depth. The cost is that a
        ///                   plane seen along its own normal thins to a line,
        ///                   which is the reported symptom: from the wrong angle
        ///                   the plant vanishes.
        ///
        ///   GrassBillboard  Rotates about Y to face the camera, waving. Never
        ///                   edge-on from any angle, so the flatness cannot be
        ///                   seen directly. The cost is that it is not a real
        ///                   object: every instance turns with the camera, so a
        ///                   field has no parallax between its plants and swims
        ///                   slightly as you pan. Uniform orientation also makes
        ///                   repetition of the one texture more obvious than a
        ///                   random rotation does.
        ///
        /// GrassBillboard is chosen for these five. The argument is not that it
        /// is better in the abstract — Grass is the more honest rendering, and
        /// is effectively what the other four uprights now get by going down the
        /// mesh path with real crossed geometry. It is that these five have NO
        /// crossed geometry available to them: with one quad and no way to add a
        /// second, hiding the flatness beats displaying it, and plants swimming
        /// slightly is a smaller artefact than plants disappearing as the camera
        /// turns.
        ///
        /// So this is a stopgap keyed to a gap in the data and should be
        /// revisited rather than kept. Recovering UVs for these five in dme2obj
        /// moves them onto the mesh path automatically and this constant stops
        /// applying to them; four of the five already carry a base colour
        /// semantic, so UVs are the only thing missing.
        ///
        /// Switchable in place on already-imported terrains, without re-reading a
        /// single density map, via Noth1z1 > Zone > Flora Billboards > ... — the
        /// point being that this is a judgement about how it looks, and wants to
        /// be A/B'd in the viewport rather than argued from here.
        /// </summary>
        private const DetailRenderMode NoUvUprightRenderMode = DetailRenderMode.GrassBillboard;

        /// <summary>
        /// Alpha below which a mesh-path flora texel is discarded.
        ///
        /// The flora coverage masks are close to binary — across the five albedo
        /// textures in use, only 6.1-8.4% of texels fall between 8 and 247 — so
        /// the threshold sits in a genuine gap and its exact value barely moves
        /// the silhouette. 0.5 is the middle of that gap and URP's own default.
        /// </summary>
        private const float FoliageAlphaCutoff = 0.5f;

        /// <summary>
        /// Cells per detail patch, overriding whatever the manifest declares.
        ///
        /// A patch is the unit Unity combines into ONE mesh: DetailCombinedMesh-
        /// GenerationJob builds a single vertex buffer per patch per prototype,
        /// and that job is what appears in all three alloc-side crash dumps,
        /// under VertexData::Resize. Patch size is therefore the most direct
        /// lever on the allocation that fails.
        ///
        /// The manifest says 32, which at 512 resolution and 4 m cells is a
        /// 128 m patch holding 1024 cells. Measured worst case across the 750
        /// mesh-path slots, in vertices in a single combined patch mesh:
        ///
        ///   perPatch   patch     worst verts   slots over the 65,535
        ///     32       128 m       2.71 M         426 of 750
        ///     16        64 m       788.5 k        276 of 750
        ///      8        32 m       200.7 k         99 of 750
        ///
        /// 16 is set here because it is a real 3.4x reduction and costs only
        /// draw calls. But note what the table says: it does NOT clear the
        /// limit. 788.5 k is still 12x past the 16-bit index ceiling and 276
        /// slots remain over it, so this alone should not be expected to make a
        /// 25-terrain import survive — see the note on density in ImportAll.
        /// The figure this was chosen against elsewhere, 60 k dropping to 15 k,
        /// does not reproduce against the actual density maps.
        /// </summary>
        private const int DetailResolutionPerPatch = 16;

        /// <summary>
        /// Correction for the unresolved unit of the zone's flora density.
        ///
        /// terrain-flora.js states in its own header that rule.density has no
        /// established unit: read as instances per 64 m tile the rules reach
        /// 37.8 plants/m2 for grassSprig, which its author calls hard to credit;
        /// read per chunk the same numbers give a plausible 2.4. A chunk is 4x4
        /// tiles, so the two readings differ by 16. The generator ships the high
        /// one at densityScale 1.0 and records the assumption in the manifest so
        /// it can be corrected later — this is that correction.
        ///
        /// Applied here rather than by re-running the generator with
        /// --density-scale 0.0625, which is the other valid route. Doing it in
        /// the importer keeps the 835 generated maps as the authored record,
        /// makes the correction one reversible constant instead of 37 MB of
        /// regenerated intermediate data, and leaves flora.json's per-prototype
        /// `instances` meaning what the zone actually says. The cost is that
        /// density can now be scaled in two places; the generator's remains at
        /// 1.0 and should stay there while this is non-unity.
        ///
        /// HELD AT 1.0 DELIBERATELY. The correction was measured and it works —
        /// at 1/16 the worst combined patch mesh falls from 788.5k vertices to
        /// 49,777 and every one of the 750 mesh-path slots clears the 16-bit
        /// index ceiling. It is not applied here because deciding the unit of
        /// rule.density is a judgement about the source data, and it belongs in
        /// terrain-flora.js where the manifest records the assumption, not in
        /// the importer where it would silently disagree with the maps on disk
        /// and with flora.json's own `instances` field.
        ///
        /// The route, if it is ever taken, is
        /// `node terrain-flora.js --density-scale 0.0625 ...`, which regenerates
        /// the maps and records the scale in the manifest. This constant exists
        /// so the mechanism is present and tested rather than invented under
        /// pressure later; it must stay at 1.0 while the generator's is 1.0, or
        /// density is scaled twice.
        ///
        /// The crash is addressed instead by useInstancing, which removes the
        /// combining job the dumps actually fail inside rather than fitting
        /// under its limit. See UseInstancingOnMeshPath.
        /// </summary>
        private const float DensityScale = 1f;

        /// <summary>
        /// Ceiling on a single cell's instance count, applied by scaling rather
        /// than clipping so relative density survives.
        ///
        /// 255 is the identity — the maps already clamp there — and is the
        /// default because capping turns out to be a weak lever on this data.
        /// Measured at perPatch 16, worst combined-mesh vertices: 788.5 k
        /// uncapped, 739.2 k at 32, 465.0 k at 16. The density is broadly
        /// spread rather than spiky, so a cap trims a thin tail and leaves the
        /// bulk untouched; it cannot substitute for getting the absolute
        /// density right.
        /// </summary>
        private const int MaxInstancesPerCell = 255;

        /// <summary>
        /// Whether mesh-path prototypes are drawn with GPU instancing.
        ///
        /// This is the fix for the 25-terrain crash, and it is a different KIND
        /// of fix from the patch-size and density levers. Those reduce the size
        /// of the allocation that fails; this removes it.
        ///
        /// Every alloc-side crash dump ends in DetailCombinedMeshGenerationJob
        /// under VertexData::Resize, and the free-side ones in
        /// MinimalMeshData::~MinimalMeshData under DetailPatchRender. Both are
        /// the combined-mesh path: Unity builds one merged vertex buffer per
        /// patch per prototype, and at 292.9M instances those buffers reach
        /// 2.71M vertices each. With instancing there is no merged buffer at
        /// all — the prototype mesh is submitted once with a per-instance
        /// transform stream — so the job that fails is never scheduled and the
        /// 65,535 index ceiling stops being a constraint rather than being
        /// squeezed under.
        ///
        /// Two conditions, both already met on this path. The render mode must
        /// be VertexLit, which every mesh-path prototype already uses. And the
        /// material must have instancing enabled, which
        /// ZoneMaterialLibrary.ApplyFoliageRendering already sets — see
        /// EnsureInstancingOnFallback for the models it does not reach.
        ///
        /// Texture-path prototypes are untouched: they are drawn by Unity's own
        /// grass shader through a path that does not take a prototype mesh, and
        /// the flag has no meaning there.
        /// </summary>
        private const bool UseInstancingOnMeshPath = true;

        /// <summary>
        /// Which terrains the sample menu item does.
        /// </summary>
        private static readonly string[] SampleTerrains = { "2_2", "0_0", "1_0" };

        [MenuItem("Noth1z1/Zone/Import Flora Detail (sample terrains)")]
        public static void ImportSample() => Import(SampleTerrains);

        [MenuItem("Noth1z1/Zone/Import Flora Detail (all terrains)")]
        public static void ImportAll() => Import(null);

        [MenuItem("Noth1z1/Zone/Flora Billboards/Face Camera (GrassBillboard)")]
        private static void UseGrassBillboard() => SetTextureRenderMode(DetailRenderMode.GrassBillboard);

        [MenuItem("Noth1z1/Zone/Flora Billboards/Fixed Orientation (Grass)")]
        private static void UseGrass() => SetTextureRenderMode(DetailRenderMode.Grass);

        /// <summary>
        /// Flips every texture-path prototype between Grass and GrassBillboard
        /// on the already-imported terrains, so the two can be compared in the
        /// viewport instead of argued about.
        ///
        /// Exists because the choice is a judgement about how a field of grass
        /// reads when you walk through it and turn around, which no amount of
        /// reasoning from the data settles — see NoUvUprightRenderMode for what
        /// each mode costs. NoUvUprightRenderMode remains what a fresh import
        /// uses; this overrides it after the fact and is overwritten by the next
        /// import, which is the right way round for an experiment.
        ///
        /// Mesh-path prototypes are left alone. Their renderMode is VertexLit,
        /// which is what draws the authored geometry with its own material;
        /// putting one into a grass mode would discard the crossed quads that
        /// are the entire reason it is on the mesh path.
        ///
        /// This rewrites the prototype list but NOT the density maps, so it runs
        /// in about a second against the full import's minutes. That rests on
        /// Unity preserving the detail database when the list is reassigned at
        /// unchanged length — true, but a quiet reset would silently delete
        /// every map, so it is checked per terrain rather than trusted.
        /// </summary>
        private static void SetTextureRenderMode(DetailRenderMode mode)
        {
            string[] guids = AssetDatabase.FindAssets("t:TerrainData", new[] { DataFolder });
            if (guids.Length == 0)
            {
                Debug.LogError($"[Flora] No TerrainData assets under {DataFolder}. " +
                               "Run Noth1z1 > Build Terrain Grid, then import the flora.");
                return;
            }

            int terrainsChanged = 0, slotsChanged = 0, alreadySet = 0, meshSkipped = 0, noFlora = 0;

            foreach (string guid in guids)
            {
                string assetPath = AssetDatabase.GUIDToAssetPath(guid);
                var data = AssetDatabase.LoadAssetAtPath<TerrainData>(assetPath);
                if (data == null)
                    continue;

                DetailPrototype[] prototypes = data.detailPrototypes;
                if (prototypes == null || prototypes.Length == 0)
                {
                    noFlora++;
                    continue;
                }

                int changedHere = 0;
                for (int i = 0; i < prototypes.Length; i++)
                {
                    if (prototypes[i].usePrototypeMesh)
                    {
                        meshSkipped++;
                        continue;
                    }

                    if (prototypes[i].renderMode == mode)
                    {
                        alreadySet++;
                        continue;
                    }

                    prototypes[i].renderMode = mode;
                    changedHere++;
                }

                if (changedHere == 0)
                    continue;

                /* Checksum one layer across the write. Reassigning detailPrototypes
                 * is documented to keep the detail database only while the length
                 * is unchanged, and the failure if that ever stops holding is 835
                 * density maps quietly zeroed — recoverable only by re-importing,
                 * and easy not to notice until the flora is simply gone. */
                long before = ChecksumDetailLayer(data, 0);

                data.detailPrototypes = prototypes;

                long after = ChecksumDetailLayer(data, 0);
                if (before != after)
                {
                    Debug.LogError($"[Flora] {Path.GetFileNameWithoutExtension(assetPath)}: detail layer 0 " +
                                   $"changed from {before} to {after} when the prototype list was " +
                                   "reassigned, so Unity cleared the detail database. Stopping before this " +
                                   "spreads; re-import the flora to restore this terrain.", data);
                    return;
                }

                EditorUtility.SetDirty(data);
                terrainsChanged++;
                slotsChanged += changedHere;
            }

            AssetDatabase.SaveAssets();

            Debug.Log($"[Flora] Texture-path render mode set to {mode} — {slotsChanged} prototype slot(s) " +
                      $"across {terrainsChanged} terrain(s); {alreadySet} already set, {meshSkipped} mesh-path " +
                      $"slot(s) left on VertexLit, {noFlora} terrain(s) hold no detail prototypes.\n" +
                      "Density maps untouched and verified intact. A fresh import resets this to " +
                      $"{NoUvUprightRenderMode}.");
        }

        /// <summary>
        /// Order-sensitive checksum of one detail layer, for proving the detail
        /// database survived an edit. Position-weighted so that a reordering,
        /// not merely a change in total, still shows up.
        /// </summary>
        private static long ChecksumDetailLayer(TerrainData data, int layer)
        {
            if (layer >= data.detailPrototypes.Length)
                return 0;

            int w = data.detailWidth, h = data.detailHeight;
            int[,] cells = data.GetDetailLayer(0, 0, w, h, layer);

            long sum = 0;
            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                    sum += (long)cells[y, x] * (x + 1 + (y + 1) * 7919);

            return sum;
        }

        /// <param name="only">
        /// Terrain tags to import, or null for every terrain in the manifest.
        /// </param>
        private static void Import(string[] only)
        {
            if (!File.Exists(FloraManifestPath))
            {
                Debug.LogError($"[Flora] No manifest at {FloraManifestPath}. Run terrain-flora.js first.");
                return;
            }

            FloraManifest manifest;
            try
            {
                manifest = JsonUtility.FromJson<FloraManifest>(File.ReadAllText(FloraManifestPath));
            }
            catch (Exception e)
            {
                Debug.LogError($"[Flora] {FloraManifestPath} unreadable: {e.Message}");
                return;
            }

            if (!ValidateManifest(manifest))
                return;

            // One scatter-mode report per run, so re-running says it again.
            scatterModeReported = false;

            // Re-seeded so a re-import of the same maps reproduces the same
            // scatter rather than drifting with however many layers ran before.
            densityDither = new System.Random(DensityDitherSeed);

            int resolution = manifest.detailResolution;

            // The one allocation. See the class comment.
            int[,] layer = new int[resolution, resolution];

            // Selected up front so a tag that matches nothing is an error before
            // any terrain is touched, rather than a quiet short run.
            var selected = new List<FloraTerrain>();
            foreach (FloraTerrain t in manifest.terrains)
            {
                if (only == null || Array.IndexOf(only, $"{t.gridX}_{t.gridY}") >= 0)
                    selected.Add(t);
            }

            if (only != null && selected.Count != only.Length)
            {
                Debug.LogError($"[Flora] Asked for {only.Length} terrain(s) — {string.Join(", ", only)} — " +
                               $"but the manifest holds {selected.Count} of them. " +
                               "Regenerate with terrain-flora.js covering those terrains.");
                return;
            }

            int count = selected.Count;
            var missingPrototypes = new HashSet<string>();
            var stats = new PathStats();
            int terrainsDone = 0, layersWritten = 0, prototypesResolved = 0;
            long cellsNonZero = 0, instances = 0;
            int prunedEmpty = 0;
            var prunedNames = new List<string>();

            try
            {
                for (int i = 0; i < count; i++)
                {
                    FloraTerrain record = selected[i];
                    EditorUtility.DisplayProgressBar("Flora detail maps",
                        $"{record.file}  ({i + 1}/{count})", (float)i / count);

                    string assetPath = $"{DataFolder}/{record.file}.asset";
                    var data = AssetDatabase.LoadAssetAtPath<TerrainData>(assetPath);
                    if (data == null)
                    {
                        Debug.LogError($"[Flora] No TerrainData at {assetPath}. " +
                                       "Run Noth1z1/Build Terrain Grid first.");
                        return;
                    }

                    // Resolve every prototype before touching the terrain, so a
                    // missing model cannot leave a terrain half-populated with a
                    // prototype list that no longer matches its layers.
                    var prototypes = new List<DetailPrototype>(record.detailPrototypes.Length);
                    var sources = new List<FloraPrototype>(record.detailPrototypes.Length);

                    foreach (FloraPrototype proto in record.detailPrototypes)
                    {
                        /* A slot whose whole map scales to under one instance
                         * draws nothing, yet still costs a prototype slot and a
                         * full detail layer — 256 KB resident per terrain at
                         * this resolution, and a slot is the unit Unity builds a
                         * combined mesh for whether or not it is empty.
                         *
                         * Nothing was prunable before the density correction:
                         * terrain-flora.js already omits prototypes with no
                         * instances, so all 835 slots carried at least one. The
                         * correction is what creates them — 22 slots authored
                         * with 1 to 13 instances across a whole 2048 m terrain,
                         * which is a rounding artefact of the eco rules rather
                         * than anything anyone placed.
                         *
                         * Decided from the manifest's own per-prototype total
                         * rather than by summing the map, so it costs no extra
                         * decode and stays deterministic regardless of the
                         * dither. */
                        if (proto.instances * DensityScale < 1f)
                        {
                            prunedEmpty++;
                            prunedNames.Add($"{record.file}/{proto.name}");
                            continue;
                        }

                        if (!TryBuildPrototype(proto, stats, out DetailPrototype built))
                        {
                            missingPrototypes.Add(proto.model);
                            continue;
                        }

                        prototypes.Add(built);
                        sources.Add(proto);
                        prototypesResolved++;
                    }

                    if (prototypes.Count == 0)
                    {
                        Debug.LogWarning($"[Flora] {record.file}: no prototype resolved, terrain skipped.");
                        continue;
                    }

                    /* Order matters. SetDetailResolution clears the detail
                     * database, so it has to precede both the prototype list and
                     * every layer, or the run ends with the maps thrown away and
                     * no error to say so. */
                    data.SetDetailResolution(resolution, DetailResolutionPerPatch);
                    data.detailPrototypes = prototypes.ToArray();

                    /* Cell values are instance counts, so the mode has to be
                     * InstanceCountMode or Unity reinterprets them as coverage
                     * percentages. Read and set through reflection deliberately:
                     * this API moved between Unity versions, and a hard
                     * reference that fails to compile takes script compilation
                     * down for every Editor attached to the project. */
                    EnsureInstanceCountMode(data, record.file);

                    for (int p = 0; p < sources.Count; p++)
                    {
                        FloraPrototype proto = sources[p];
                        string path = Path.Combine(FloraSourceDir, proto.file);

                        byte[] pixels = DecodeRgbaPng(path, out int width, out int height, out string error);
                        if (pixels == null)
                        {
                            Debug.LogError($"[Flora] {proto.file}: {error}");
                            return;
                        }

                        if (width != resolution || height != resolution)
                        {
                            Debug.LogError($"[Flora] {proto.file} is {width}x{height}, " +
                                           $"expected {resolution}x{resolution}.");
                            return;
                        }

                        long written = FillLayer(layer, pixels, resolution, out long nonZero);
                        instances += written;
                        cellsNonZero += nonZero;

                        data.SetDetailLayer(0, 0, p, layer);
                        layersWritten++;
                    }

                    EditorUtility.SetDirty(data);
                    terrainsDone++;
                }
            }
            finally
            {
                EditorUtility.ClearProgressBar();
            }

            AssetDatabase.SaveAssets();

            Debug.Log($"[Flora] {terrainsDone} terrain(s), {layersWritten} detail layers, " +
                      $"{prototypesResolved} prototype slots, {instances:N0} instances over " +
                      $"{cellsNonZero:N0} populated cells.\n" +
                      $"Detail database now resident: about {ResidentMegabytes(layersWritten, resolution):F1} MB " +
                      $"across the imported terrains (one byte per cell per prototype).");

            if (DensityScale < 1f)
            {
                Debug.Log($"[Flora] Density scaled by {DensityScale:0.####} (1/{1f / DensityScale:0}) — the " +
                          "per-chunk reading of rule.density rather than the per-tile one terrain-flora.js " +
                          $"ships. Instances written: {instances:N0} against {instances / DensityScale:N0} " +
                          "authored.\nThis is the unverified half of the flora pipeline; it is a judgement " +
                          "about the source data, and it is set in one constant if it needs revisiting.");
            }

            if (prunedEmpty > 0)
            {
                Debug.Log($"[Flora] Pruned {prunedEmpty} prototype slot(s) that scale to under one instance " +
                          $"across a whole terrain, saving {prunedEmpty * (double)resolution * resolution / (1024 * 1024):F1} MB " +
                          "of detail database and the same number of combined-mesh slots:\n" +
                          string.Join(", ", prunedNames));
            }

            if (missingPrototypes.Count > 0)
            {
                Debug.LogWarning($"[Flora] {missingPrototypes.Count} model(s) had no converted asset and were " +
                                 $"skipped: {string.Join(", ", missingPrototypes)}\n" +
                                 "Z_Flora_Radial_WildGrass01_LOD0.dme is expected here — no .adr references it, " +
                                 "so convert-asset.js cannot resolve its material. It is worth 8 instances.");
            }

            Debug.Log($"[Flora] Prototype slots by path: {stats.MeshPath} mesh (authored geometry, own " +
                      $"material, scale as multiplier), {stats.TexturePath} texture " +
                      $"({NoUvUprightRenderMode}, sized in metres, tinted).\n" +
                      $"A model billboards only when it is BOTH upright (height >= " +
                      $"{UprightAspectRatio:0.##} x footprint) and UV-less; anything else keeps its mesh.");

            if (stats.UprightOnMesh.Count > 0)
            {
                Debug.Log($"[Flora] {stats.UprightOnMesh.Count} upright model(s) have UVs and so kept their " +
                          $"authored crossed-quad geometry instead of billboarding: " +
                          string.Join(", ", stats.UprightOnMesh) + "\n" +
                          "Their materials were switched to alpha-clipped and double-sided. They lose the " +
                          "zone's healthyColor/dryColor tint, which only the grass shader applies — that is " +
                          "the trade for not reading as a flat plane.");
            }

            if (stats.Billboarded.Count > 0)
            {
                Debug.Log($"[Flora] {stats.Billboarded.Count} upright model(s) have no UVs and are drawn as a " +
                          $"single {NoUvUprightRenderMode} quad: " + string.Join(", ", stats.Billboarded) + "\n" +
                          "Compare the two modes in place with Noth1z1 > Zone > Flora Billboards > ... — no " +
                          "re-import needed. Recovering UVs for these in dme2obj would move them onto the " +
                          "mesh path and retire the question.");
            }

            if (stats.FoliageMaterialMissing.Count > 0)
            {
                Debug.LogWarning($"[Flora] {stats.FoliageMaterialMissing.Count} model(s) have UVs but could " +
                                 "not be switched to foliage rendering, so they will draw as opaque " +
                                 "single-sided rectangles: " + string.Join(", ", stats.FoliageMaterialMissing) +
                                 "\nEither no project-owned material reached the renderer or its shader " +
                                 "declares no _AlphaClip/_Cull; the per-model warning above says which.");
            }

            if (stats.InstancingUnavailable.Count > 0)
            {
                Debug.LogWarning($"[Flora] {stats.InstancingUnavailable.Count} mesh-path model(s) have no " +
                                 "project-owned material, so GPU instancing could not be enabled and they " +
                                 "will draw one call per instance: " +
                                 string.Join(", ", stats.InstancingUnavailable) + "\n" +
                                 "These are the models with no UVs, which get the shared built-in fallback " +
                                 "material — read-only and shared with every primitive in the project, so " +
                                 "not ours to change. Recovering their UVs gives them a material of their " +
                                 "own and fixes this at the same time.");
            }

            if (stats.NoPathAvailable.Count > 0)
            {
                Debug.LogWarning($"[Flora] {stats.NoPathAvailable.Count} model(s) were dropped entirely — no " +
                                 "UVs for the mesh path and no albedo semantic for the texture path: " +
                                 string.Join(", ", stats.NoPathAvailable));
            }

            if (stats.Untextured.Count > 0)
            {
                Debug.LogWarning($"[Flora] {stats.Untextured.Count} mesh-path model(s) have no UVs in their " +
                                 ".obj, so ZoneModelLibrary builds no material and they render untextured " +
                                 "grey: " + string.Join(", ", stats.Untextured) + "\n" +
                                 "Accepted deliberately — these are ground litter, and flat and grey is closer " +
                                 "to right than upright and brown. Fixing it properly means recovering UVs in " +
                                 "dme2obj; the flora albedo hash cannot reach them because no material is built.");
            }

            Debug.Log($"[Flora] Detail patches are {DetailResolutionPerPatch} cells " +
                      $"({DetailResolutionPerPatch * 4} m); scatter mode is set per terrain — see the line " +
                      "above for what it was.\n" +
                      $"Mesh-path instancing is {(UseInstancingOnMeshPath ? "ON" : "OFF")}.\n" +
                      "With instancing on, DetailCombinedMeshGenerationJob is not scheduled at all, so the " +
                      "combined-mesh vertex ceiling that the crash dumps fail against does not apply. For " +
                      "reference, the worst combined patch mesh WITHOUT instancing measures 2.71M vertices " +
                      "at perPatch 32 and 788.5k at perPatch 16, against a 65,535 16-bit index ceiling; " +
                      "patch size alone never cleared it. Density is unchanged at the authored value.\n" +
                      "If a 25-terrain import still fails, check this log for models whose material could " +
                      "not take instancing — those fall back to one draw call per instance.");
        }

        /// <summary>
        /// Copies one map into the shared buffer, returning the instance total.
        ///
        /// Every cell is assigned, which is what lets the buffer be reused
        /// without clearing. Red is the density; green and blue repeat it and
        /// alpha is a constant 255.
        /// </summary>
        private static long FillLayer(int[,] layer, byte[] pixels, int resolution, out long nonZero)
        {
            long total = 0;
            nonZero = 0;

            for (int y = 0; y < resolution; y++)
            {
                int sourceRow = (FlipVertically ? resolution - 1 - y : y) * resolution * 4;
                for (int x = 0; x < resolution; x++)
                {
                    int value = pixels[sourceRow + x * 4];      // red
                    if (value > MaxInstancesPerCell) value = MaxInstancesPerCell;
                    if (value > 0) value = ScaleDensity(value);
                    layer[y, x] = value;
                    total += value;
                    if (value > 0) nonZero++;
                }
            }

            return total;
        }

        /// <summary>
        /// Applies <see cref="DensityScale"/> to one cell, rounding
        /// stochastically so the expected instance count is preserved.
        ///
        /// Plain rounding would be lossy in a way that matters here. At 1/16 the
        /// mean populated cell falls from about 7.4 instances to 0.46, so
        /// truncation deletes every cell below 1 — which is most of them — and
        /// nearest-rounding deletes everything below 0.5 while promoting the
        /// rest, turning a smooth gradient into a hard threshold at one
        /// particular density. Rounding up on the fraction with that probability
        /// keeps the total right and lets the gradient live in the FRACTION of
        /// cells that carry a plant rather than in each cell's count. This is
        /// the same technique terrain-flora.js uses for sparse rules, and the
        /// reason it exists there is the reason it is needed here.
        ///
        /// So below roughly 1 instance per cell the map becomes a dither. That
        /// is the generator's own documented worry about low density scales, and
        /// it is accepted: 512x512 cells over a 2048 m terrain is a fine enough
        /// grid that dithered coverage still reads as a gradient at any distance
        /// a plant this size is visible from.
        /// </summary>
        private static int ScaleDensity(int value)
        {
            if (DensityScale >= 1f)
                return value;

            float scaled = value * DensityScale;
            int whole = (int)scaled;
            float fraction = scaled - whole;

            if (fraction > 0f && densityDither.NextDouble() < fraction)
                whole++;

            return whole;
        }

        /// <summary>
        /// Dither source for <see cref="ScaleDensity"/>, re-seeded per run so
        /// two imports of the same maps produce the same terrain. A fixed seed
        /// rather than an unseeded Random for the same reason movement code
        /// carries its own generator: an unsynced source makes a result that
        /// cannot be reproduced when it looks wrong.
        /// </summary>
        private static System.Random densityDither = new System.Random(DensityDitherSeed);

        private const int DensityDitherSeed = 20260807;

        /// <summary>
        /// Picks a path for one prototype and builds it, reporting false when
        /// neither path can be satisfied.
        ///
        /// DetailPrototype takes either a prototype MESH, rendered with its own
        /// material and keeping the geometry it was authored with, or a
        /// prototype TEXTURE, rendered as one quad through Unity's grass shader.
        ///
        /// The mesh path is preferred and the texture path is the fallback. A
        /// model takes the texture path only when it is BOTH upright (so a
        /// vertical quad is a defensible stand-in — see UprightAspectRatio) and
        /// UV-less (so no material can be built for it and the mesh path would
        /// draw it grey). Everything else keeps its own geometry.
        ///
        /// Note the two conditions do different jobs. Upright-ness decides
        /// whether a billboard would be an acceptable substitute; UV presence
        /// decides whether a substitute is needed at all.
        ///
        /// The two also read the size fields differently, which is the other
        /// half of this method:
        ///
        ///   mesh    minWidth/maxWidth/minHeight/maxHeight MULTIPLY the mesh, so
        ///           the zone's scale range goes through unchanged.
        ///   texture they are the billboard's size in METRES, so the zone's
        ///           scale has to be multiplied by the model's own dimensions
        ///           first, width and height separately.
        ///
        /// Sending the raw scale down the texture path is what produced 3 m
        /// leaf litter: the numbers cluster near 1, so as metres they are all
        /// roughly human height whatever the plant actually is.
        ///
        /// Try-shaped rather than returning null so it compiles whether Unity
        /// declares DetailPrototype a class or a struct; this was written
        /// without a compiler to hand and that is not a detail worth guessing.
        /// </summary>
        private static bool TryBuildPrototype(FloraPrototype proto,
                                              PathStats stats,
                                              out DetailPrototype result)
        {
            result = default;

            string stem = Stem(proto.model);
            ModelInfo model = Measure(stem);
            if (!model.Valid)
            {
                Debug.LogWarning($"[Flora] {stem}: no converted .obj to measure.");
                return false;
            }

            /* flora.json sets all four size fields from one scale range, because
             * the zone authors one. Either pair reads it. */
            float minScale = proto.minWidth;
            float maxScale = proto.maxWidth;

            /* The texture path is the fallback, not the default: it is taken
             * only when the model is upright AND has no UVs. Upright-ness says a
             * vertical quad would be an acceptable stand-in; the missing UVs are
             * what make a stand-in necessary. An upright model that HAS UVs goes
             * down the mesh path and keeps its crossed quads. */
            bool billboard = model.IsUpright && !model.HasUvs;

            if (!billboard)
            {
                GameObject prefab = ResolvePrototypeMesh(proto.model);
                if (prefab == null)
                    return false;

                /* The mesh path renders the prefab's own material, so a model
                 * whose .obj carries no UVs gets ZoneModelLibrary's untextured
                 * fallback and draws grey. Accepted deliberately for the flat
                 * models: flat and grey is closer to right than upright and
                 * brown. Reported per model rather than left to be discovered in
                 * the viewport. */
                if (model.HasUvs)
                {
                    /* Alpha clipping and double-sided culling, which URP Lit does
                     * not do by default and which foliage cannot render without.
                     * Applied here rather than inside EnsureMaterial because
                     * EnsurePrefab skips the material build entirely when the
                     * prefab's provenance is already current. */
                    if (!TryApplyFoliageRendering(prefab, stem))
                        stats.FoliageMaterialMissing.Add(stem);

                    if (model.IsUpright)
                        stats.UprightOnMesh.Add(stem);
                }
                else
                {
                    stats.Untextured.Add(stem);
                }

                /* Instancing draws the prototype's own material, so a model
                 * whose material is the shared built-in fallback would have
                 * instancing off and silently fall back to one draw per
                 * instance. Caught here rather than left to the frame rate. */
                if (UseInstancingOnMeshPath && !EnsureInstancingEnabled(prefab, stem))
                    stats.InstancingUnavailable.Add(stem);

                stats.MeshPath++;
                result = new DetailPrototype
                {
                    prototype = prefab,
                    usePrototypeMesh = true,

                    /* The crash fix. See UseInstancingOnMeshPath — this removes
                     * the combined-mesh job the crash dumps fail inside, rather
                     * than reducing the size of what it allocates. */
                    useInstancing = UseInstancingOnMeshPath,

                    /* VertexLit draws the mesh with its material and does NOT
                     * apply healthyColor/dryColor — those belong to the grass
                     * shader. The zone tints are therefore inert on this path,
                     * which is the trade for keeping the authored geometry. */
                    renderMode = DetailRenderMode.VertexLit,

                    // Multipliers here, so the zone's range goes through as-is.
                    minWidth = minScale,
                    maxWidth = maxScale,
                    minHeight = minScale,
                    maxHeight = maxScale,
                    healthyColor = ToColor(proto.healthyColor),
                    dryColor = ToColor(proto.dryColor),
                    noiseSpread = NoiseSpread
                };

                return true;
            }

            Texture2D texture = ZoneMaterialLibrary.EnsureBaseColourTexture(
                ZoneModelLibrary.DefaultAssetRoot, stem + ".adr");

            if (texture == null)
            {
                /* Both paths are now exhausted: no UVs to build a material from
                 * and no albedo semantic to billboard with. Worth naming as such
                 * rather than reporting only the texture-path half, because the
                 * model is dropped entirely and neither message alone says so. */
                stats.NoPathAvailable.Add(stem);
                Debug.LogWarning($"[Flora] {stem}: no UVs and no base-colour texture classified, so " +
                                 "neither path can draw it and it is dropped. Its .adr carries a " +
                                 "semanticHash of 0 on every texture, which is the corpus-wide " +
                                 "no-semantic case rather than a gap in ZoneMaterialLibrary.Semantics.");
                return false;
            }

            stats.TexturePath++;
            stats.Billboarded.Add(stem);
            result = new DetailPrototype
            {
                /* prototype stays null. Unity treats a non-null prototype as the
                 * mesh path regardless of usePrototypeMesh, so leaving a stale
                 * prefab here would silently override the texture. */
                usePrototypeMesh = false,
                prototypeTexture = texture,

                /* Both grass modes build the quad, alpha-cut it, animate it with
                 * the wind settings and tint it between healthyColor and
                 * dryColor — which is how the zone's per-eco tints reach the
                 * screen at all. Which of the two, and why, is the whole subject
                 * of NoUvUprightRenderMode. */
                renderMode = NoUvUprightRenderMode,

                /* Metres, not multipliers. Width comes from the model's widest
                 * horizontal extent and height from its own height, because the
                 * two differ sharply — the lupine is 0.14 m across and 0.85 m
                 * tall, and one number for both fields made it a square. */
                minWidth = model.Footprint * minScale,
                maxWidth = model.Footprint * maxScale,
                minHeight = model.Height * minScale,
                maxHeight = model.Height * maxScale,
                healthyColor = ToColor(proto.healthyColor),
                dryColor = ToColor(proto.dryColor),
                noiseSpread = NoiseSpread
            };

            return true;
        }

        /// <summary>
        /// What each model did during a run, gathered for the closing report.
        ///
        /// Sets rather than lists: a model backs several prototypes across
        /// several terrains, so every one of these would otherwise be counted
        /// once per terrain and read as 25x more models than exist.
        /// </summary>
        private class PathStats
        {
            public int TexturePath;
            public int MeshPath;

            /// <summary>Upright models that kept their crossed quads.</summary>
            public readonly SortedSet<string> UprightOnMesh = new SortedSet<string>();

            /// <summary>Upright, UV-less models drawn as a single quad.</summary>
            public readonly SortedSet<string> Billboarded = new SortedSet<string>();

            /// <summary>Mesh-path models with no UVs, so no material — grey.</summary>
            public readonly SortedSet<string> Untextured = new SortedSet<string>();

            /// <summary>Had UVs, but foliage rendering could not be applied.</summary>
            public readonly SortedSet<string> FoliageMaterialMissing = new SortedSet<string>();

            /// <summary>No UVs and no albedo semantic: dropped outright.</summary>
            public readonly SortedSet<string> NoPathAvailable = new SortedSet<string>();

            /// <summary>Mesh-path models whose material could not take instancing.</summary>
            public readonly SortedSet<string> InstancingUnavailable = new SortedSet<string>();
        }

        /// <summary>
        /// Turns on GPU instancing for a prototype's material, reporting false
        /// when there is no project-owned material to turn it on for.
        ///
        /// Separate from TryApplyFoliageRendering because the two apply to
        /// different sets. Foliage rendering is only wanted where there are UVs
        /// and so a real material; instancing is wanted on EVERY mesh-path
        /// prototype, including the untextured ones, because the reason for it
        /// is the combined-mesh job rather than the shading.
        ///
        /// A material with instancing off does not fail — it draws one call per
        /// instance, which across a field of thousands is worse than the
        /// combined mesh it replaced. So this returns false rather than
        /// silently proceeding, and the run names the models it could not
        /// reach.
        /// </summary>
        private static bool EnsureInstancingEnabled(GameObject prefab, string stem)
        {
            var renderer = prefab.GetComponentInChildren<MeshRenderer>();
            Material material = renderer != null ? renderer.sharedMaterial : null;
            if (material == null)
                return false;

            /* The built-in fallback lives in a read-only package and is shared
             * with every primitive in the project, so it is neither ours to
             * change nor safe to. */
            string path = AssetDatabase.GetAssetPath(material);
            if (string.IsNullOrEmpty(path) || !path.StartsWith("Assets/", StringComparison.Ordinal))
                return false;

            if (material.enableInstancing)
                return true;

            material.enableInstancing = true;
            EditorUtility.SetDirty(material);
            return true;
        }

        /// <summary>
        /// Switches a mesh-path model's material over to foliage rendering,
        /// reporting false when the prefab has no material to switch.
        ///
        /// Reaching through the prefab rather than rebuilding the material is
        /// deliberate: it reads whatever ZoneModelLibrary actually put on the
        /// renderer, so a prefab that was already current — and whose material
        /// was therefore never rebuilt this run — is still corrected.
        /// </summary>
        private static bool TryApplyFoliageRendering(GameObject prefab, string stem)
        {
            var renderer = prefab.GetComponentInChildren<MeshRenderer>();
            Material material = renderer != null ? renderer.sharedMaterial : null;

            if (material == null)
                return false;

            /* ZoneModelLibrary falls back to Unity's built-in cube material when
             * it built none of its own. That asset lives in a read-only package,
             * so clipping it would fail — and if it somehow succeeded it would
             * apply to every primitive in the project. */
            string path = AssetDatabase.GetAssetPath(material);
            if (string.IsNullOrEmpty(path) || !path.StartsWith("Assets/", StringComparison.Ordinal))
            {
                Debug.LogWarning($"[Flora] {stem}: mesh path resolved to the shared fallback material " +
                                 $"'{material.name}' at '{path}', which is not ours to clip. It will " +
                                 "render as a solid rectangle until it has a material of its own.");
                return false;
            }

            return ZoneMaterialLibrary.ApplyFoliageRendering(material, FoliageAlphaCutoff);
        }

        /// <summary>
        /// A model's measurements, read once from the .obj it was converted to.
        ///
        /// The .obj is what Unity actually receives, so it is what gets measured
        /// — not the DME, which the pipeline has already transformed by the time
        /// anything here sees it. Bounds come out in metres: these meshes are
        /// authored world-scale, median height 0.15 m, so the zone's scale range
        /// multiplies them rather than replacing them.
        /// </summary>
        private struct ModelInfo
        {
            public bool Valid;
            public bool HasUvs;
            public float Width;
            public float Height;
            public float Depth;
            public int Vertices;

            /// <summary>Widest horizontal extent — what a billboard has to cover.</summary>
            public float Footprint => Mathf.Max(Width, Depth);

            /// <summary>
            /// Tall enough relative to its footprint to read as a standing plant
            /// rather than as something lying on the ground.
            /// </summary>
            public bool IsUpright => Height >= Footprint * UprightAspectRatio;
        }

        private static readonly Dictionary<string, ModelInfo> MeasureCache =
            new Dictionary<string, ModelInfo>();

        /// <summary>
        /// Measures a model's bounds, UV presence and vertex count in one pass.
        ///
        /// Cached because the same model backs several prototypes across several
        /// terrains, and re-reading a file to answer three questions that never
        /// change is the sort of thing that turns a 20-second import into a
        /// minute for no reason.
        /// </summary>
        private static ModelInfo Measure(string stem)
        {
            if (MeasureCache.TryGetValue(stem, out ModelInfo cached))
                return cached;

            var info = new ModelInfo();
            string objPath = ZoneModelLibrary.SourceObjPath(ZoneModelLibrary.DefaultAssetRoot, stem + ".adr");

            if (File.Exists(objPath))
            {
                float minX = float.MaxValue, minY = float.MaxValue, minZ = float.MaxValue;
                float maxX = float.MinValue, maxY = float.MinValue, maxZ = float.MinValue;

                foreach (string line in File.ReadLines(objPath))
                {
                    if (line.StartsWith("vt ", StringComparison.Ordinal))
                    {
                        info.HasUvs = true;
                        continue;
                    }

                    if (!line.StartsWith("v ", StringComparison.Ordinal))
                        continue;

                    string[] parts = line.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length < 4)
                        continue;

                    if (!float.TryParse(parts[1], System.Globalization.NumberStyles.Float,
                                        System.Globalization.CultureInfo.InvariantCulture, out float x) ||
                        !float.TryParse(parts[2], System.Globalization.NumberStyles.Float,
                                        System.Globalization.CultureInfo.InvariantCulture, out float y) ||
                        !float.TryParse(parts[3], System.Globalization.NumberStyles.Float,
                                        System.Globalization.CultureInfo.InvariantCulture, out float z))
                        continue;

                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (z < minZ) minZ = z;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                    if (z > maxZ) maxZ = z;
                    info.Vertices++;
                }

                if (info.Vertices > 0)
                {
                    info.Valid = true;
                    info.Width = maxX - minX;
                    info.Height = maxY - minY;
                    info.Depth = maxZ - minZ;
                }
            }

            MeasureCache[stem] = info;
            return info;
        }

        /// <summary>Model name minus the LOD suffix; the converted folder's name.</summary>
        private static string Stem(string modelName) =>
            modelName.EndsWith("_LOD0.dme", StringComparison.OrdinalIgnoreCase)
                ? modelName.Substring(0, modelName.Length - "_LOD0.dme".Length)
                : modelName;

        /// <summary>
        /// RGBA 0-255 from the manifest. Already un-swapped: the zone stores
        /// tints BGRA and zone-flora.js reports them RGBA, so these go straight
        /// through. Reading them as BGRA again turns grass into mint.
        /// </summary>
        private static Color ToColor(int[] rgba)
        {
            if (rgba == null || rgba.Length < 3)
                return Color.white;

            float a = rgba.Length > 3 ? rgba[3] / 255f : 1f;
            return new Color(rgba[0] / 255f, rgba[1] / 255f, rgba[2] / 255f, a);
        }

        /// <summary>
        /// flora.json names the .dme; convert-asset.js wrote a folder named for
        /// the .adr. Every one of the 40 converted flora is the model minus
        /// "_LOD0.dme", which was checked across all of them, but the mapping is
        /// a convention rather than a guarantee — so a miss is reported against
        /// the path it looked for instead of failing silently.
        /// </summary>
        private static GameObject ResolvePrototypeMesh(string modelName)
        {
            string stem = modelName;
            if (stem.EndsWith("_LOD0.dme", StringComparison.OrdinalIgnoreCase))
                stem = stem.Substring(0, stem.Length - "_LOD0.dme".Length);

            string objPath = ZoneModelLibrary.SourceObjPath(ZoneModelLibrary.DefaultAssetRoot, stem + ".adr");
            if (!File.Exists(objPath))
            {
                Debug.LogWarning($"[Flora] {modelName}: no converted .obj at {objPath}");
                return null;
            }

            GameObject prefab = ZoneModelLibrary.EnsurePrefab(
                ZoneModelLibrary.DefaultAssetRoot, stem + ".adr", Handedness, out ZoneModelStatus status);

            if (prefab == null)
                Debug.LogWarning($"[Flora] {modelName}: prefab build returned {status}.");

            return prefab;
        }

        /// <summary>
        /// Puts a terrain on InstanceCountMode, reporting what it found.
        ///
        /// The cell values these maps carry are INSTANCE COUNTS — terrain-flora.js
        /// derives each from the eco rule's density times the cell area, applies
        /// stochastic rounding and clamps at 255, and the manifest's per-prototype
        /// `instances` is the sum of the map. Under CoverageMode Unity instead
        /// reads 0-255 as a coverage fraction and derives its own instance count
        /// from the prototype, which discards the authored density relationship
        /// entirely. So InstanceCountMode is what makes the maps mean what they
        /// were generated to mean.
        ///
        /// Worth being explicit about, because CoverageMode superficially "fixes"
        /// the instance-count overshoot by making the numbers mean something
        /// else. The overshoot is real but its cause is upstream: terrain-flora.js
        /// says in its own header that rule.density has no established unit, and
        /// that the per-64 m-tile reading it ships gives 37.8 plants/m2 while the
        /// per-chunk reading gives a plausible 2.4 — a factor of about 16. That
        /// is a density-scale question to settle in the generator, not a scatter
        /// mode to flip here.
        ///
        /// Reflection because the API moved between Unity versions; the builder
        /// previously declined to set this at all for that reason. A missing
        /// property is reported once and skipped rather than failing the import.
        /// </summary>
        private static void EnsureInstanceCountMode(TerrainData data, string label)
        {
            PropertyInfo property = typeof(TerrainData).GetProperty("detailScatterMode");
            if (property == null)
            {
                if (!scatterModeReported)
                {
                    scatterModeReported = true;
                    Debug.LogWarning("[Flora] TerrainData has no 'detailScatterMode' property in this Unity " +
                                     "version, so scatter mode could not be verified. Check Terrain Settings " +
                                     "manually: the cell values are instance counts, not coverage.");
                }
                return;
            }

            object want;
            try { want = Enum.Parse(property.PropertyType, "InstanceCountMode"); }
            catch (Exception e)
            {
                if (!scatterModeReported)
                {
                    scatterModeReported = true;
                    Debug.LogWarning($"[Flora] 'InstanceCountMode' is not a value of " +
                                     $"{property.PropertyType.Name}: {e.Message}");
                }
                return;
            }

            object current = property.GetValue(data);

            if (!scatterModeReported)
            {
                scatterModeReported = true;
                Debug.Log($"[Flora] Detail scatter mode was {current} on {label}" +
                          (Equals(current, want)
                              ? " — already InstanceCountMode, which is what these maps require."
                              : " — setting it to InstanceCountMode. On CoverageMode the 0-255 cell " +
                                "values are read as coverage fractions rather than as the instance " +
                                "counts terrain-flora.js generated, so density reads wrong."));
            }

            if (Equals(current, want))
                return;

            if (!property.CanWrite)
            {
                Debug.LogWarning($"[Flora] detailScatterMode is read-only in this Unity version; " +
                                 $"{label} stays on {current}. Set it in Terrain Settings.");
                return;
            }

            property.SetValue(data, want);
        }

        /// <summary>One scatter-mode line per run, not one per terrain.</summary>
        private static bool scatterModeReported;

        private static double ResidentMegabytes(int layers, int resolution) =>
            (double)layers * resolution * resolution / (1024.0 * 1024.0);

        private static bool ValidateManifest(FloraManifest manifest)
        {
            if (manifest == null || manifest.terrains == null || manifest.terrains.Length == 0)
            {
                Debug.LogError("[Flora] Manifest holds no terrains.");
                return false;
            }

            if (manifest.detailResolution <= 0 || manifest.detailResolutionPerPatch <= 0)
            {
                Debug.LogError($"[Flora] Manifest resolution is {manifest.detailResolution} / " +
                               $"{manifest.detailResolutionPerPatch}.");
                return false;
            }

            /* Against the constant actually passed to SetDetailResolution, not
             * against the manifest's own figure — the manifest's is no longer
             * what is used, and validating it would pass a value that is never
             * written while letting a bad override through. */
            if (manifest.detailResolution % DetailResolutionPerPatch != 0)
            {
                Debug.LogError($"[Flora] detailResolution {manifest.detailResolution} is not a multiple of " +
                               $"DetailResolutionPerPatch {DetailResolutionPerPatch}; Unity will reject it.");
                return false;
            }

            /* The shared buffer is sized once, so a terrain disagreeing about
             * resolution would silently write the wrong shape. */
            foreach (FloraTerrain t in manifest.terrains)
            {
                if (t.detailResolution != manifest.detailResolution)
                {
                    Debug.LogError($"[Flora] {t.file} declares resolution {t.detailResolution} against the " +
                                   $"manifest's {manifest.detailResolution}; the shared buffer assumes one size.");
                    return false;
                }

                if (t.detailPrototypes == null || t.detailPrototypes.Length == 0)
                    Debug.LogWarning($"[Flora] {t.file} declares no prototypes.");
            }

            return true;
        }

        /* --------------------------------------------------------------- png -- */

        /// <summary>
        /// Reads the PNGs this pipeline writes: 8-bit RGBA, non-interlaced,
        /// filter 0 on every row, one or more IDAT chunks.
        ///
        /// Every one of those is asserted rather than assumed. A general decoder
        /// is not needed and a lenient one is worse than none — a row read
        /// through the wrong filter produces a density map that is plausible and
        /// wrong, which is the failure that survives review.
        /// </summary>
        private static byte[] DecodeRgbaPng(string path, out int width, out int height, out string error)
        {
            width = 0;
            height = 0;
            error = null;

            byte[] file;
            try
            {
                file = File.ReadAllBytes(path);
            }
            catch (Exception e)
            {
                error = e.Message;
                return null;
            }

            byte[] signature = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
            if (file.Length < 8)
            {
                error = "file is too short to be a PNG";
                return null;
            }

            for (int i = 0; i < signature.Length; i++)
            {
                if (file[i] != signature[i])
                {
                    error = "not a PNG";
                    return null;
                }
            }

            var idat = new List<byte>();
            int at = 8;

            while (at + 8 <= file.Length)
            {
                int length = ReadBigEndianInt32(file, at);
                string type = System.Text.Encoding.ASCII.GetString(file, at + 4, 4);
                int body = at + 8;

                if (length < 0 || body + length > file.Length)
                {
                    error = $"chunk '{type}' runs past the end of the file";
                    return null;
                }

                if (type == "IHDR")
                {
                    width = ReadBigEndianInt32(file, body);
                    height = ReadBigEndianInt32(file, body + 4);
                    int depth = file[body + 8];
                    int colour = file[body + 9];
                    int interlace = file[body + 12];

                    if (depth != 8 || colour != 6 || interlace != 0)
                    {
                        error = $"expected 8-bit RGBA non-interlaced (depth 8, colour 6, interlace 0), " +
                                $"got depth {depth}, colour {colour}, interlace {interlace}";
                        return null;
                    }
                }
                else if (type == "IDAT")
                {
                    for (int i = 0; i < length; i++)
                        idat.Add(file[body + i]);
                }
                else if (type == "IEND")
                {
                    break;
                }

                at = body + length + 4;             // + CRC
            }

            if (width <= 0 || height <= 0)
            {
                error = "no IHDR";
                return null;
            }

            byte[] raw;
            try
            {
                raw = Inflate(idat.ToArray());
            }
            catch (Exception e)
            {
                error = "IDAT inflate failed: " + e.Message;
                return null;
            }

            int stride = width * 4;
            if (raw.Length != (stride + 1) * height)
            {
                error = $"inflated {raw.Length} bytes, expected {(stride + 1) * height}";
                return null;
            }

            var pixels = new byte[stride * height];
            for (int y = 0; y < height; y++)
            {
                int filter = raw[y * (stride + 1)];
                if (filter != 0)
                {
                    error = $"row {y} uses filter {filter}; this reader only handles filter 0";
                    return null;
                }

                Buffer.BlockCopy(raw, y * (stride + 1) + 1, pixels, y * stride, stride);
            }

            return pixels;
        }

        /// <summary>
        /// zlib payload to raw bytes. DeflateStream does not understand zlib's
        /// two-byte header, so it is skipped explicitly rather than by hoping.
        /// </summary>
        private static byte[] Inflate(byte[] zlibData)
        {
            using (var input = new MemoryStream(zlibData, 2, zlibData.Length - 2))
            using (var deflate = new DeflateStream(input, CompressionMode.Decompress))
            using (var output = new MemoryStream())
            {
                deflate.CopyTo(output);
                return output.ToArray();
            }
        }

        private static int ReadBigEndianInt32(byte[] buffer, int at) =>
            (buffer[at] << 24) | (buffer[at + 1] << 16) | (buffer[at + 2] << 8) | buffer[at + 3];

        /* ---------------------------------------------------------- manifest -- */

        [Serializable]
        private class FloraManifest
        {
            public string zone;
            public int detailResolution;
            public int detailResolutionPerPatch;
            public float metresPerCell;
            public float densityScale;
            public string prototypeKey;
            public FloraTerrain[] terrains;
        }

        [Serializable]
        private class FloraTerrain
        {
            public string file;
            public int gridX;
            public int gridY;
            public float posX;
            public float posZ;
            public int detailResolution;
            public int detailResolutionPerPatch;
            public FloraPrototype[] detailPrototypes;
        }

        [Serializable]
        private class FloraPrototype
        {
            public int detailIndex;
            public string prototype;
            public string name;
            public string model;
            public string texture;          // placeholder for 10 of 45; do not use
            public string file;
            public float minWidth;
            public float maxWidth;
            public float minHeight;
            public float maxHeight;
            public int[] healthyColor;
            public int[] dryColor;
            public int instances;
            public int coveredCells;
        }
    }
}
