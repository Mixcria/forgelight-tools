using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using UnityEditor;
using UnityEngine;

// Namespace is Noth1z1.EditorTools rather than ...EditorTools.Terrain for the
// reason spelled out at the top of TerrainGridBuilder.cs: a namespace segment
// named Terrain shadows UnityEngine.Terrain for every unqualified use inside it.
//
// System is deliberately not imported, so the bare name Object stays
// unambiguously UnityEngine.Object; System.Array is spelled out where needed.
namespace Noth1z1.EditorTools
{
    /// <summary>
    /// Puts the authored ForgeLight ground back on the terrain: 23 TerrainLayers
    /// out of the zone's eco table, and a per-terrain splat map blended from the
    /// chunk masks.
    ///
    /// This supersedes TerrainLayerBuilder, which covered the whole world in the
    /// single material identifiable by name because the blend was not decoded
    /// yet. It is now decoded — terrain-alphamap.js resolves each tile's 128x128
    /// CTG mask against that tile's own eco array — so the ground can carry its
    /// roads, riverbeds and forest floor instead of uniform dirt.
    ///
    /// ---------------------------------------------------------------------
    /// Each terrain gets only the layers it uses
    ///
    /// The zone names 23 distinct ground surfaces, but no single 2 km terrain
    /// uses more than 14 and the corners use 8. Binding all 23 everywhere would
    /// cost every terrain the extra shader passes — URP's terrain shader blends
    /// four layers per pass — for layers whose weight is zero across the whole
    /// tile. So the layer list per terrain is the one alphamaps.json recorded as
    /// actually used, and the splat channel order follows it exactly.
    ///
    /// ---------------------------------------------------------------------
    /// The control PNGs are decoded here, not imported
    ///
    /// 75 control maps at 1024x1024 RGBA is 71 MB of intermediate data whose
    /// only destination is TerrainData's own alphamap. Importing them as project
    /// assets would commit that 71 MB to the repo forever to hold values that
    /// are already stored a second time inside the .asset files. So this file
    /// carries a small PNG reader instead (8-bit RGBA, non-interlaced, which is
    /// what dds2png.js's encodePng writes) and only the 46 layer textures — the
    /// ones a material actually references — are copied into Assets/.
    ///
    /// Decoding rather than importing also removes a question that would
    /// otherwise have to be answered by eye. Unity's texture space is bottom-up
    /// while PNG's is top-down, so GetPixels32 and the file disagree about which
    /// row is row 0; reading the file directly means the row order is the one
    /// the generator wrote, and FlipVertically below is the only place it can
    /// change.
    ///
    /// ---------------------------------------------------------------------
    /// Assigns to the TerrainData assets, not to the scene
    ///
    /// Same reasoning as TerrainLayerBuilder: all 25 terrains reference their
    /// TerrainData by GUID, so writing there reaches every one of them without
    /// opening, dirtying or saving a scene — which matters when that scene holds
    /// the terrain grid and 490 spawned props.
    ///
    /// One thing is not reachable that way. materialTemplate lives on the Terrain
    /// COMPONENT rather than on TerrainData, so AssignTerrainMaterial is the sole
    /// place here that needs a scene. It works on already-loaded scenes only and
    /// marks them dirty rather than saving: opening or saving the terrain scene
    /// unprompted would risk whatever else is open, and that is not a trade to
    /// make on the user's behalf. Nothing else here loads a scene.
    ///
    /// Idempotent by comparison rather than by a marker: a terrain already
    /// holding this resolution, these layers and this alphamap is skipped, and
    /// textures and layer assets are updated in place so their GUIDs survive.
    /// </summary>
    public static class TerrainSplatBuilder
    {
        /// <summary>Where terrain-layers.js and terrain-alphamap.js write.</summary>
        private static string SourceRoot => ForgeLightPaths.Combine("terrain-unity");

        private static string LayerSourceDir => Path.Combine(SourceRoot, "layers");
        private static string AlphaSourceDir => Path.Combine(SourceRoot, "alphamaps");
        private static string LayerManifestPath => Path.Combine(LayerSourceDir, "terrain-layers.json");
        private static string AlphaManifestPath => Path.Combine(AlphaSourceDir, "alphamaps.json");

        /// <summary>Where TerrainGridBuilder wrote the TerrainData assets.</summary>
        private const string DataFolder = "Assets/H1Z1/Terrain";

        private const string TextureRoot = DataFolder + "/Textures";
        private const string LayerRoot = DataFolder + "/Layers";

        /// <summary>Project-owned replacement for the package-cache TerrainLit.mat.</summary>
        private const string TerrainMaterialPath = DataFolder + "/Z2_TerrainLit.mat";

        private const string TerrainShaderName = "Universal Render Pipeline/Terrain/Lit";

        /// <summary>
        /// Both are <c>shader_feature_local</c>, so each has to be enabled on the
        /// material or the variant that samples those textures is never compiled.
        /// </summary>
        private static readonly string[] RequiredKeywords = { "_NORMALMAP", "_MASKMAP" };

        /// <summary>
        /// Row order of the control PNGs relative to Unity's alphamap indexing.
        ///
        /// False, and measured rather than assumed. terrain-alphamap.js writes
        /// row (tile.y - baseTY) * texelsPerTile and derives the terrain's world
        /// posZ from that same baseTY, so file row 0 is minimum world Z — which
        /// is where Unity's alphamap[0, x] sits. cnk-terrain-grid.js indexes its
        /// heightmap identically, which is why TerrainGridBuilder.FlipVertically
        /// is also false; the two have to agree or the splat slides off the
        /// landform it was painted for.
        ///
        /// If the ground ever comes out mirrored north/south against the terrain
        /// it sits on — roads running through hillsides rather than valleys —
        /// this is the one line to flip.
        /// </summary>
        private const bool FlipVertically = false;

        /// <summary>
        /// Fallback gloss, for a manifest written before smoothness was derived.
        ///
        /// URP's TerrainLit multiplies the layer's smoothness by the diffuse
        /// alpha, and terrain-layers.js writes alpha 255, so the value lands
        /// unmodified either way.
        ///
        /// This used to be the value for all 23 layers, which is what made the
        /// ground read as painted rather than surfaced: one gloss for snow,
        /// asphalt, grass and standing water meant light had nothing to tell them
        /// apart by. terrain-layers.js now derives a per-surface value from the
        /// _sbny spec pair, and this survives only so an older manifest still
        /// imports.
        /// </summary>
        private const float FallbackSmoothness = 0.05f;

        /// <summary>
        /// How far a read-back alphamap value may sit from what was written.
        ///
        /// Unity keeps splat weights as bytes and renormalises them so a texel's
        /// layers sum to 255, so a correct round-trip still moves by a couple of
        /// quantisation steps; four is slack, not tolerance for a bug. The worst
        /// difference actually observed is logged, so drift toward this bound is
        /// visible rather than silently absorbed.
        /// </summary>
        private const float AlphamapTolerance = 4f / 255f;

        /// <summary>Unity's own limits on alphamap resolution.</summary>
        private static readonly int[] ValidResolutions = { 16, 32, 64, 128, 256, 512, 1024, 2048 };

        // JsonUtility assigns these by reflection, which the compiler cannot see,
        // so every field draws CS0649 "never assigned".
#pragma warning disable 0649

        [System.Serializable]
        private class LayerManifest
        {
            public string zone;
            public int layerCount;
            public LayerRecord[] layers;
        }

        [System.Serializable]
        private class LayerRecord
        {
            public int layer;
            public string name;
            public string diffuseTexture;
            public string normalMapTexture;
            public float[] tileSize;
            public float[] tileOffset;

            /// <summary>
            /// The per-eco scale the shipped <see cref="tileSize"/> was derived
            /// from, as <c>1 / detailScale</c>. Read separately because that
            /// derivation is not usable as it stands and this is the number the
            /// correction is applied to — see <see cref="ResolveTileSize"/>.
            /// </summary>
            public float detailScale;

            /// <summary>Hardcoded 1 in the generator, not recovered from the zone.</summary>
            public float normalScale;

            public float smoothness;

            /// <summary>
            /// How <see cref="smoothness"/> was derived, and the only reliable
            /// test for whether it was derived at all. JsonUtility cannot tell an
            /// absent float from a zero, and zero is a value the data genuinely
            /// produces — z2_snow's spec range is (0,0,0,0) — so keying the
            /// fallback on the number would silently overwrite matte surfaces
            /// with a default gloss.
            /// </summary>
            public string smoothnessSource;

            public bool hasSmoothness => !string.IsNullOrEmpty(smoothnessSource);
        }

        [System.Serializable]
        private class AlphaManifest
        {
            public string zone;
            public float terrainSizeM;
            public int alphamapResolution;
            public int layerCount;
            public AlphaLayerRef[] layers;
            public TerrainRecord[] terrains;
        }

        /// <summary>
        /// The manifest's global layer table, which spells the layer index
        /// "index". A terrain's own layer list spells the same thing "layer",
        /// so it gets its own type below rather than one class with both fields
        /// and a default — JsonUtility leaves absent fields at their serialized
        /// default, and relying on which of two names was populated would make
        /// the parse silently produce layer 0 for everything.
        /// </summary>
        [System.Serializable]
        private class AlphaLayerRef
        {
            public int index;
            public string name;
        }

        /// <summary>One entry of a terrain's own layer list. Spells it "layer".</summary>
        [System.Serializable]
        private class TerrainLayerRef
        {
            public int layer;
            public string name;
        }

        [System.Serializable]
        private class TerrainRecord
        {
            public string file;
            public int gridX;
            public int gridY;
            public float posX;
            public float posZ;
            public int alphamapResolution;
            public TerrainLayerRef[] layers;
            public ControlRecord[] controlTextures;
        }

        [System.Serializable]
        private class ControlRecord
        {
            public string file;
            public int[] layers;
        }

#pragma warning restore 0649

        [MenuItem("Noth1z1/Terrain/Build And Assign Splat Layers")]
        public static void BuildAndAssign()
        {
            LayerManifest layerManifest = LoadLayerManifest();
            if (layerManifest == null)
                return;

            AlphaManifest alphaManifest = LoadAlphaManifest(layerManifest);
            if (alphaManifest == null)
                return;

            if (!PreflightFiles(layerManifest, alphaManifest))
                return;

            EnsureFolder(TextureRoot);
            EnsureFolder(LayerRoot);

            // ----------------------------------------------------------- layers
            var layerAssets = new Dictionary<int, TerrainLayer>();
            int texturesWritten = 0, texturesCurrent = 0, layersCreated = 0, layersUpdated = 0;

            try
            {
                for (int i = 0; i < layerManifest.layers.Length; i++)
                {
                    LayerRecord record = layerManifest.layers[i];
                    Progress("Terrain layers", $"{record.name}  ({i + 1}/{layerManifest.layers.Length})",
                             (float)i / layerManifest.layers.Length);

                    Texture2D diffuse = ImportTexture(
                        Path.Combine(LayerSourceDir, record.diffuseTexture), sRgb: true, normalMap: false,
                        ref texturesWritten, ref texturesCurrent);
                    Texture2D normal = ImportTexture(
                        Path.Combine(LayerSourceDir, record.normalMapTexture), sRgb: false, normalMap: true,
                        ref texturesWritten, ref texturesCurrent);

                    if (diffuse == null)
                    {
                        Debug.LogError($"[Splat] Layer {record.layer} ({record.name}): " +
                                       $"{record.diffuseTexture} failed to import. Nothing was assigned.");
                        return;
                    }

                    TerrainLayer layer = BuildLayer(record, diffuse, normal, ref layersCreated, ref layersUpdated);
                    layerAssets[record.layer] = layer;
                }
            }
            finally
            {
                ClearProgress();
            }

            // --------------------------------------------------------- terrains
            int assigned = 0, alreadyCorrect = 0, missing = 0;
            float worstDifference = 0f;
            long emptyTexels = 0;
            var applied = new List<string>();

            try
            {
                for (int i = 0; i < alphaManifest.terrains.Length; i++)
                {
                    TerrainRecord record = alphaManifest.terrains[i];
                    Progress("Terrain splat maps", $"{record.file}  ({i + 1}/{alphaManifest.terrains.Length})",
                             (float)i / alphaManifest.terrains.Length);

                    string assetPath = $"{DataFolder}/{record.file}.asset";
                    var data = AssetDatabase.LoadAssetAtPath<TerrainData>(assetPath);
                    if (data == null)
                    {
                        Debug.LogError($"[Splat] No TerrainData at {assetPath}. " +
                                       "Run Noth1z1/Build Terrain Grid first.");
                        missing++;
                        continue;
                    }

                    if (!ApplyTerrain(record, data, assetPath, layerAssets,
                                      ref assigned, ref alreadyCorrect, ref worstDifference,
                                      ref emptyTexels, applied))
                        return;
                }
            }
            finally
            {
                ClearProgress();
            }

            Material terrainMaterial = EnsureTerrainMaterial();
            AssetDatabase.SaveAssets();

            if (terrainMaterial != null)
                AssignTerrainMaterial(terrainMaterial);

            // On-disk sizes, read after the save rather than predicted from the
            // layer counts: the point of the check is that the alphamaps reached
            // the file, and only the file can say that.
            long totalBytes = 0;
            foreach (TerrainRecord record in alphaManifest.terrains)
            {
                var info = new FileInfo(Path.GetFullPath($"{DataFolder}/{record.file}.asset"));
                if (info.Exists)
                    totalBytes += info.Length;
            }

            Debug.Log(
                $"[Splat] {alphaManifest.terrains.Length} terrain(s): {assigned} assigned, " +
                $"{alreadyCorrect} already correct, {missing} missing.\n" +
                $"{layerManifest.layers.Length} TerrainLayer(s) in {LayerRoot} " +
                $"({layersCreated} created, {layersUpdated} updated); " +
                $"{texturesWritten + texturesCurrent} texture(s) in {TextureRoot} " +
                $"({texturesWritten} written, {texturesCurrent} already current).\n" +
                $"Alphamaps {alphaManifest.alphamapResolution}x{alphaManifest.alphamapResolution} " +
                $"({alphaManifest.terrainSizeM / alphaManifest.alphamapResolution:0.##} m/texel), " +
                $"worst read-back difference {worstDifference * 255f:0.00}/255 " +
                $"(tolerance {AlphamapTolerance * 255f:0}/255)" +
                (emptyTexels > 0 ? $", {emptyTexels} texel(s) had no weight and fell back to layer 0" : "") + ".\n" +
                $"TerrainData on disk after the save: {totalBytes / 1048576f:0.#} MB total." +
                (applied.Count > 0 ? "\n" + string.Join("\n", applied) : ""));
        }

        // -------------------------------------------------------------- manifests

        private static LayerManifest LoadLayerManifest()
        {
            if (!File.Exists(LayerManifestPath))
            {
                Debug.LogError($"[Splat] No layer manifest at {LayerManifestPath}. " +
                               "Generate it with: node terrain-layers.js " +
                               "--zone Z2 --out " + LayerSourceDir);
                return null;
            }

            var manifest = JsonUtility.FromJson<LayerManifest>(File.ReadAllText(LayerManifestPath));

            // Everything below fails loudly rather than coping. A manifest that
            // breaks one of these produces ground that looks plausible and is
            // wrong by a fixed remapping, which is the hardest kind to spot.
            if (manifest == null || manifest.layers == null || manifest.layers.Length == 0)
            {
                Debug.LogError($"[Splat] {LayerManifestPath} parsed to no layers.");
                return null;
            }

            if (manifest.layers.Length != manifest.layerCount)
            {
                Debug.LogError($"[Splat] {LayerManifestPath} says layerCount {manifest.layerCount} " +
                               $"but carries {manifest.layers.Length} layers.");
                return null;
            }

            for (int i = 0; i < manifest.layers.Length; i++)
            {
                LayerRecord record = manifest.layers[i];

                // The layer index is a position in this array everywhere else, so
                // a gap or a reorder would silently misname every surface.
                if (record.layer != i)
                {
                    Debug.LogError($"[Splat] Layer at position {i} declares index {record.layer}; " +
                                   "the indices must run 0..n-1 in order.");
                    return null;
                }

                if (string.IsNullOrEmpty(record.name))
                {
                    Debug.LogError($"[Splat] Layer {i} has no name; the layer asset is named after it.");
                    return null;
                }

                if (string.IsNullOrEmpty(record.diffuseTexture))
                {
                    Debug.LogError($"[Splat] Layer {i} ({record.name}) has no diffuseTexture.");
                    return null;
                }

                if (record.tileSize == null || record.tileSize.Length != 2 ||
                    record.tileSize[0] <= 0f || record.tileSize[1] <= 0f)
                {
                    Debug.LogError($"[Splat] Layer {i} ({record.name}) has no usable tileSize.");
                    return null;
                }
            }

            return manifest;
        }

        private static AlphaManifest LoadAlphaManifest(LayerManifest layerManifest)
        {
            if (!File.Exists(AlphaManifestPath))
            {
                Debug.LogError($"[Splat] No alphamap manifest at {AlphaManifestPath}. " +
                               "Generate it with: node terrain-alphamap.js " +
                               "--chunks -80,76,-80,76 --res 1024 --out " + AlphaSourceDir);
                return null;
            }

            var manifest = JsonUtility.FromJson<AlphaManifest>(File.ReadAllText(AlphaManifestPath));

            if (manifest == null || manifest.terrains == null || manifest.terrains.Length == 0)
            {
                Debug.LogError($"[Splat] {AlphaManifestPath} parsed to no terrains.");
                return null;
            }

            if (System.Array.IndexOf(ValidResolutions, manifest.alphamapResolution) < 0)
            {
                Debug.LogError($"[Splat] alphamapResolution {manifest.alphamapResolution} is not a Unity " +
                               $"alphamap resolution (need one of {string.Join(", ", ValidResolutions)}).");
                return null;
            }

            // The two manifests are written by two scripts from one eco table.
            // If they ever disagree, the splat channels point at the wrong
            // surfaces, so cross-check them instead of trusting the shared origin.
            if (manifest.layerCount != layerManifest.layerCount)
            {
                Debug.LogError($"[Splat] {AlphaManifestPath} has {manifest.layerCount} layers but " +
                               $"{LayerManifestPath} has {layerManifest.layerCount}. Regenerate both.");
                return null;
            }

            if (manifest.layers == null || manifest.layers.Length != layerManifest.layers.Length)
            {
                int found = manifest.layers == null ? 0 : manifest.layers.Length;
                Debug.LogError($"[Splat] {AlphaManifestPath} layer table is {found} entries, " +
                               $"expected {layerManifest.layers.Length}.");
                return null;
            }

            for (int i = 0; i < manifest.layers.Length; i++)
            {
                if (manifest.layers[i].index != i || manifest.layers[i].name != layerManifest.layers[i].name)
                {
                    Debug.LogError($"[Splat] Layer {i} is '{manifest.layers[i].name}' (index " +
                                   $"{manifest.layers[i].index}) in the alphamap manifest but " +
                                   $"'{layerManifest.layers[i].name}' in the layer manifest. Regenerate both.");
                    return null;
                }
            }

            foreach (TerrainRecord record in manifest.terrains)
            {
                if (!ValidateTerrainRecord(record, manifest))
                    return null;
            }

            return manifest;
        }

        /// <summary>
        /// Confirms one terrain's layer list and control textures describe the
        /// same thing. The control maps are the channel packing of the layer
        /// list, four to a texture, so flattening them must reproduce it exactly
        /// — a disagreement means a channel would be read into the wrong layer.
        /// </summary>
        private static bool ValidateTerrainRecord(TerrainRecord record, AlphaManifest manifest)
        {
            if (string.IsNullOrEmpty(record.file))
            {
                Debug.LogError($"[Splat] {AlphaManifestPath} has a terrain with no file name.");
                return false;
            }

            if (record.layers == null || record.layers.Length == 0)
            {
                Debug.LogError($"[Splat] {record.file} lists no layers.");
                return false;
            }

            if (record.controlTextures == null || record.controlTextures.Length == 0)
            {
                Debug.LogError($"[Splat] {record.file} lists no control textures.");
                return false;
            }

            if (record.alphamapResolution != manifest.alphamapResolution)
            {
                Debug.LogError($"[Splat] {record.file} declares alphamapResolution " +
                               $"{record.alphamapResolution}, but the manifest header says " +
                               $"{manifest.alphamapResolution}.");
                return false;
            }

            int expectedControls = (record.layers.Length + 3) / 4;
            if (record.controlTextures.Length != expectedControls)
            {
                Debug.LogError($"[Splat] {record.file} has {record.layers.Length} layers, which needs " +
                               $"{expectedControls} control texture(s), but lists {record.controlTextures.Length}.");
                return false;
            }

            int slot = 0;
            foreach (ControlRecord control in record.controlTextures)
            {
                int packed = control.layers == null ? 0 : control.layers.Length;
                if (packed < 1 || packed > 4)
                {
                    Debug.LogError($"[Splat] {record.file}: {control.file} packs {packed} layers; " +
                                   "an RGBA control texture holds 1..4.");
                    return false;
                }

                for (int k = 0; k < packed; k++)
                {
                    if (slot >= record.layers.Length)
                    {
                        Debug.LogError($"[Splat] {record.file}: control textures pack more layers than the " +
                                       $"terrain's list of {record.layers.Length}.");
                        return false;
                    }

                    int global = control.layers[k];
                    if (global != record.layers[slot].layer)
                    {
                        Debug.LogError($"[Splat] {record.file}: {control.file} channel {k} carries layer " +
                                       $"{global}, but the terrain's slot {slot} is layer " +
                                       $"{record.layers[slot].layer}.");
                        return false;
                    }

                    if (global < 0 || global >= manifest.layerCount)
                    {
                        Debug.LogError($"[Splat] {record.file}: layer index {global} is outside " +
                                       $"0..{manifest.layerCount - 1}.");
                        return false;
                    }

                    slot++;
                }
            }

            if (slot != record.layers.Length)
            {
                Debug.LogError($"[Splat] {record.file}: control textures pack {slot} layers, " +
                               $"but the terrain lists {record.layers.Length}.");
                return false;
            }

            return true;
        }

        /// <summary>
        /// Checks every source file exists before anything is written, so a
        /// missing PNG fails with nothing half-applied rather than 14 terrains in.
        /// </summary>
        private static bool PreflightFiles(LayerManifest layerManifest, AlphaManifest alphaManifest)
        {
            var absent = new List<string>();

            foreach (LayerRecord record in layerManifest.layers)
            {
                string diffuse = Path.Combine(LayerSourceDir, record.diffuseTexture);
                if (!File.Exists(diffuse))
                    absent.Add(diffuse);

                if (!string.IsNullOrEmpty(record.normalMapTexture))
                {
                    string normal = Path.Combine(LayerSourceDir, record.normalMapTexture);
                    if (!File.Exists(normal))
                        absent.Add(normal);
                }
            }

            foreach (TerrainRecord record in alphaManifest.terrains)
            {
                foreach (ControlRecord control in record.controlTextures)
                {
                    string path = Path.Combine(AlphaSourceDir, control.file);
                    if (!File.Exists(path))
                        absent.Add(path);
                }
            }

            if (absent.Count == 0)
                return true;

            Debug.LogError($"[Splat] {absent.Count} source file(s) missing; nothing was changed. First few:\n" +
                           string.Join("\n", absent.GetRange(0, Mathf.Min(8, absent.Count))));
            return false;
        }

        // ------------------------------------------------------------ one terrain

        private static bool ApplyTerrain(TerrainRecord record, TerrainData data, string assetPath,
                                         Dictionary<int, TerrainLayer> layerAssets,
                                         ref int assigned, ref int alreadyCorrect, ref float worstDifference,
                                         ref long emptyTexels, List<string> applied)
        {
            int resolution = record.alphamapResolution;
            int count = record.layers.Length;

            var wanted = new TerrainLayer[count];
            for (int i = 0; i < count; i++)
            {
                if (!layerAssets.TryGetValue(record.layers[i].layer, out TerrainLayer layer))
                {
                    Debug.LogError($"[Splat] {record.file} wants layer {record.layers[i].layer} " +
                                   $"({record.layers[i].name}), which was not built.");
                    return false;
                }

                wanted[i] = layer;
            }

            float[,,] desired = ReadAlphamap(record, resolution, count, ref emptyTexels);
            if (desired == null)
                return false;

            // Skip only on evidence: same resolution, same layers in the same
            // order, and an alphamap that already matches. Anything less would
            // make a re-run after a re-conversion a no-op over stale weights.
            if (data.alphamapResolution == resolution && SameLayers(data.terrainLayers, wanted))
            {
                float difference = MaxDifference(data.GetAlphamaps(0, 0, resolution, resolution), desired);
                if (difference <= AlphamapTolerance)
                {
                    worstDifference = Mathf.Max(worstDifference, difference);
                    alreadyCorrect++;
                    return true;
                }
            }

            string absolute = Path.GetFullPath(assetPath);
            long before = File.Exists(absolute) ? new FileInfo(absolute).Length : 0L;

            // Order matters. Assigning alphamapResolution reallocates the splat
            // maps and resets them to the first layer at full weight, so it has
            // to happen before the layers and before the weights, or it silently
            // undoes both.
            if (data.alphamapResolution != resolution)
                data.alphamapResolution = resolution;

            data.terrainLayers = wanted;
            data.SetAlphamaps(0, 0, desired);
            EditorUtility.SetDirty(data);

            // Read back rather than trust the setter. Unity requantises to bytes
            // and renormalises, so this is a bounds check, not an equality one.
            float readBack = MaxDifference(data.GetAlphamaps(0, 0, resolution, resolution), desired);
            worstDifference = Mathf.Max(worstDifference, readBack);

            if (readBack > AlphamapTolerance)
            {
                Debug.LogError($"[Splat] {record.file}: alphamap read back {readBack * 255f:0.00}/255 away from " +
                               $"what was written, past the {AlphamapTolerance * 255f:0}/255 tolerance.");
                return false;
            }

            if (data.alphamapResolution != resolution || data.terrainLayers.Length != count)
            {
                Debug.LogError($"[Splat] {record.file}: after assignment the terrain reports resolution " +
                               $"{data.alphamapResolution} and {data.terrainLayers.Length} layer(s), " +
                               $"expected {resolution} and {count}.");
                return false;
            }

            applied.Add($"  {record.file}: {count} layers, {record.controlTextures.Length} control map(s), " +
                        $"{before / 1048576f:0.#} MB on disk before this run");
            assigned++;
            return true;
        }

        private static bool SameLayers(TerrainLayer[] existing, TerrainLayer[] wanted)
        {
            if (existing == null || existing.Length != wanted.Length)
                return false;

            for (int i = 0; i < wanted.Length; i++)
            {
                if (existing[i] != wanted[i])
                    return false;
            }

            return true;
        }

        private static float MaxDifference(float[,,] a, float[,,] b)
        {
            int h = a.GetLength(0), w = a.GetLength(1), n = a.GetLength(2);
            if (h != b.GetLength(0) || w != b.GetLength(1) || n != b.GetLength(2))
                return float.MaxValue;

            float worst = 0f;
            for (int y = 0; y < h; y++)
            {
                for (int x = 0; x < w; x++)
                {
                    for (int l = 0; l < n; l++)
                    {
                        float d = a[y, x, l] - b[y, x, l];
                        if (d < 0f) d = -d;
                        if (d > worst) worst = d;
                    }
                }
            }

            return worst;
        }

        /// <summary>
        /// Assembles one terrain's splat weights from its control PNGs.
        ///
        /// Indexing: Unity's alphamap is [y, x, layer] with y along world +Z and
        /// x along +X, and the control PNG's row index is the same +Z (see
        /// FlipVertically). Channel k of control texture c is the terrain's layer
        /// slot c*4 + k, which ValidateTerrainRecord has already checked against
        /// the manifest's own layer list.
        /// </summary>
        private static float[,,] ReadAlphamap(TerrainRecord record, int resolution, int count, ref long emptyTexels)
        {
            var map = new float[resolution, resolution, count];

            for (int c = 0; c < record.controlTextures.Length; c++)
            {
                ControlRecord control = record.controlTextures[c];
                string path = Path.Combine(AlphaSourceDir, control.file);

                byte[] pixels = DecodeRgbaPng(path, out int width, out int height, out string error);
                if (pixels == null)
                {
                    Debug.LogError($"[Splat] {control.file}: {error}");
                    return null;
                }

                if (width != resolution || height != resolution)
                {
                    Debug.LogError($"[Splat] {control.file} is {width}x{height}, " +
                                   $"expected {resolution}x{resolution}.");
                    return null;
                }

                int channels = control.layers.Length;
                for (int y = 0; y < resolution; y++)
                {
                    int sourceRow = (FlipVertically ? resolution - 1 - y : y) * resolution * 4;
                    for (int x = 0; x < resolution; x++)
                    {
                        int at = sourceRow + x * 4;
                        for (int k = 0; k < channels; k++)
                            map[y, x, c * 4 + k] = pixels[at + k] / 255f;
                    }
                }
            }

            // Renormalise. The generator normalised in floating point and then
            // quantised to bytes, so the sums arrive a fraction off 1; Unity
            // would renormalise anyway, and doing it here means the read-back
            // check compares against what was actually asked for.
            for (int y = 0; y < resolution; y++)
            {
                for (int x = 0; x < resolution; x++)
                {
                    float sum = 0f;
                    for (int l = 0; l < count; l++)
                        sum += map[y, x, l];

                    if (sum > 1e-6f)
                    {
                        float inverse = 1f / sum;
                        for (int l = 0; l < count; l++)
                            map[y, x, l] *= inverse;
                    }
                    else
                    {
                        // No weight anywhere. Explicit rather than left to
                        // Unity, whose choice for an all-zero texel is not
                        // documented; counted so it is not invisible.
                        map[y, x, 0] = 1f;
                        emptyTexels++;
                    }
                }
            }

            return map;
        }

        // --------------------------------------------------------------- assets

        /// <summary>
        /// How many metres one repeat of a layer's texture spans.
        ///
        /// THE SHIPPED tileSize IS NOT USABLE AS IT STANDS, and this is why the
        /// ground rendered flat. terrain-layers.js derives it as
        /// <c>1 / detailScale</c> and says so in its own manifest, along with the
        /// reason to doubt it: that gives a median of about <b>1400 texels per
        /// metre</b> against a usual 100-500. The formula it replaced,
        /// 64 / detailScale, gave 22 — too blurry to read as a surface. One
        /// reading is ~6x too coarse, its replacement ~4x too fine, and the truth
        /// sits between them.
        ///
        /// What the overshoot looks like is not "slightly too sharp". At 0.5 m per
        /// repeat a 1024 texture is finer than the screen can resolve at any
        /// standing distance, so every pixel averages many texels, mipmapping
        /// collapses it to the texture's mean colour, and the ground renders as
        /// FLAT UNTEXTURED PAINT. Against the reference footage — visible blades,
        /// tufts, dirt breaking through — ours was a uniform olive plane. It reads
        /// as a missing texture rather than as a tiling error, which is why it
        /// lasted: the textures were bound correctly the whole time.
        ///
        /// WHAT IS SETTLED AND WHAT IS FITTED. The direction is settled, from
        /// disassembly: the terrain effects sample with world position in METRES
        /// multiplied by detailScale, so a repeat spans 1/detailScale metres, and
        /// the old 64x factor conflated two UV paths (the 1/64 scale reaches
        /// TEXCOORD0, which samples only the detail mask). What is NOT settled —
        /// the manifest is explicit — is that the eco tail float reaches the shader
        /// uniform unchanged; the effects compile in 1.0 defaults and carry no
        /// evidence either way. Pinning it means finding where the engine sets the
        /// constant, which is in the executable, not in shader bytecode.
        ///
        /// So this is a FIT, stated as one. The relative ordering the data gives is
        /// preserved — a layer authored finer stays finer — and the population is
        /// placed inside the plausible band:
        ///
        ///   * <see cref="DetailScaleMetres"/> = 8 puts the median layer
        ///     (detailScale 1.688, 1024 px) at 4.7 m per repeat, about 220
        ///     texels/m, near the middle of 100-500.
        ///   * the clamp is on TEXEL DENSITY, not on an absolute metre floor,
        ///     because density is what decides whether a surface reads and it is
        ///     the quantity with a defensible range. The generator's 0.25 m floor
        ///     was papering over the same overshoot with a number that means
        ///     something different on a 2048 texture than on a 512 one.
        ///
        /// The outliers are why a clamp is needed at all: z2_rock declares
        /// detailScale 100, deriving 0.08 m, which is not a plausible authored
        /// value for anything.
        /// </summary>
        private static Vector2 ResolveTileSize(LayerRecord record, Texture2D diffuse)
        {
            float shipped = record.tileSize != null && record.tileSize.Length == 2 &&
                            record.tileSize[0] > 0f
                ? record.tileSize[0]
                : 1f;

            /* A manifest predating the detailScale field leaves it at 0, and the
             * shipped tileSize is then the only thing to fall back to. It is wrong
             * in the way described above, but inventing a number from a field that
             * was never written would be worse, and the caller logs which path a
             * layer took. */
            float metres = record.detailScale > 0f
                ? DetailScaleMetres / record.detailScale
                : shipped;

            /* Clamped against the texture's real dimensions rather than an assumed
             * 1024 — z2_rock is 2048 and would otherwise land at half the intended
             * density. */
            int px = diffuse != null ? Mathf.Max(diffuse.width, diffuse.height) : 1024;
            float min = px / MaxTexelsPerMetre;
            float max = px / MinTexelsPerMetre;
            float clamped = Mathf.Clamp(metres, min, max);

            if (!Mathf.Approximately(clamped, metres))
            {
                Debug.Log($"[Splat] {record.name}: detailScale {record.detailScale:0.###} derives " +
                          $"{metres:0.00} m, clamped to {clamped:0.00} m " +
                          $"({px}px = {px / clamped:0} texels/m, band {MinTexelsPerMetre:0}-{MaxTexelsPerMetre:0}).");
            }

            return new Vector2(clamped, clamped);
        }

        /// <summary>
        /// Metres per repeat at detailScale 1. Fitted, not decoded — see
        /// <see cref="ResolveTileSize"/>. Raising it coarsens every surface in
        /// step, which is the knob to reach for if the ground reads too busy.
        /// </summary>
        private const float DetailScaleMetres = 8f;

        private const float MinTexelsPerMetre = 100f;
        private const float MaxTexelsPerMetre = 500f;

        /// <summary>
        /// Creates or updates the TerrainLayer asset, in place so its GUID holds
        /// and the TerrainData assets referencing it do not dangle.
        /// </summary>
        private static TerrainLayer BuildLayer(LayerRecord record, Texture2D diffuse, Texture2D normal,
                                               ref int created, ref int updated)
        {
            string path = $"{LayerRoot}/{record.name}.terrainlayer";
            TerrainLayer layer = AssetDatabase.LoadAssetAtPath<TerrainLayer>(path);
            bool fresh = layer == null;

            if (fresh)
                layer = new TerrainLayer();

            layer.diffuseTexture = diffuse;
            layer.normalMapTexture = normal;
            layer.tileSize = ResolveTileSize(record, diffuse);
            layer.tileOffset = record.tileOffset != null && record.tileOffset.Length == 2
                ? new Vector2(record.tileOffset[0], record.tileOffset[1])
                : Vector2.zero;
            layer.normalScale = record.normalScale > 0f ? record.normalScale : 1f;

            /* Ground is dielectric, and neither texture carries a metallic
             * channel, so this is a statement about the material rather than a
             * missing import. */
            layer.metallic = 0f;
            layer.specular = Color.black;

            /* Per-surface now, from the second of the _sbny spec pair's remap
             * ranges — see terrain-layers.js. A manifest predating that field
             * arrives with 0, which is a legitimate value (z2_snow derives
             * exactly 0), so the fallback is chosen on the field being absent
             * rather than on it being zero. */
            layer.smoothness = record.hasSmoothness ? record.smoothness : FallbackSmoothness;

            /* Still no mask map. _sbny.b is a blend/height gate that would map
             * onto the height channel and the spec pair onto smoothness, but
             * ambient occlusion has no source in either texture, so a mask map
             * would be half real and half invented — and the half that is real
             * is already carried by the per-layer smoothness above. */
            layer.maskMapTexture = null;

            if (fresh)
            {
                AssetDatabase.CreateAsset(layer, path);
                created++;
            }
            else
            {
                EditorUtility.SetDirty(layer);
                updated++;
            }

            return layer;
        }

        /// <summary>
        /// Copies a layer PNG into the project and sets its importer, reusing
        /// what is there when the source has not changed.
        ///
        /// No DXT5nm correction here, unlike ZoneMaterialLibrary and
        /// TerrainLayerBuilder: terrain-layers.js already recombines the normal
        /// out of two files' alpha channels and writes it as plain RGB, so these
        /// PNGs are conventional tangent-space maps and Unity's NormalMap import
        /// is the whole of the handling.
        /// </summary>
        private static Texture2D ImportTexture(string sourcePath, bool sRgb, bool normalMap,
                                               ref int written, ref int current)
        {
            if (string.IsNullOrEmpty(sourcePath) || !File.Exists(sourcePath))
                return null;

            string destination = $"{TextureRoot}/{Path.GetFileName(sourcePath)}";
            string absolute = Path.GetFullPath(destination);
            var source = new FileInfo(sourcePath);

            bool upToDate = File.Exists(absolute) &&
                            File.GetLastWriteTimeUtc(absolute) >= source.LastWriteTimeUtc;

            if (upToDate)
            {
                current++;
            }
            else
            {
                File.Copy(sourcePath, absolute, true);
                AssetDatabase.ImportAsset(destination, ImportAssetOptions.ForceUpdate);
                written++;
            }

            var importer = AssetImporter.GetAtPath(destination) as TextureImporter;
            if (importer != null)
            {
                TextureImporterType wanted = normalMap
                    ? TextureImporterType.NormalMap
                    : TextureImporterType.Default;

                bool changed = false;
                if (importer.textureType != wanted) { importer.textureType = wanted; changed = true; }
                if (importer.sRGBTexture != sRgb) { importer.sRGBTexture = sRgb; changed = true; }

                // Layers repeat every 64 m, so the sampler has to wrap or every
                // tile boundary shows a seam.
                if (importer.wrapMode != TextureWrapMode.Repeat)
                {
                    importer.wrapMode = TextureWrapMode.Repeat;
                    changed = true;
                }

                if (!importer.mipmapEnabled)
                {
                    importer.mipmapEnabled = true;
                    changed = true;
                }

                if (changed)
                    importer.SaveAndReimport();
            }

            return AssetDatabase.LoadAssetAtPath<Texture2D>(destination);
        }

        /// <summary>
        /// Creates a project folder and every missing parent, through
        /// AssetDatabase so Unity authors the .meta files itself.
        /// </summary>
        /// <summary>
        /// A project-owned TerrainLit material with the normal and mask keywords
        /// turned on.
        ///
        /// The terrains shared URP's stock TerrainLit.mat straight out of
        /// Library/PackageCache, and both keywords are declared
        /// <c>shader_feature_local</c> — so the variant only exists if the
        /// keyword is enabled ON THE MATERIAL, and the stock asset carries only
        /// _TERRAIN_INSTANCED_PERPIXEL_NORMAL. Without _NORMALMAP,
        /// TerrainLitInput.hlsl compiles SampleLayerNormal to the constant
        /// half3(0, 0, 1): every layer's normal map was assigned, correctly
        /// imported and never read, and the ground was flat by construction.
        ///
        /// Editing the package-cache asset would not survive a package reimport
        /// and is not ours to edit, hence a copy under Assets/.
        ///
        /// _MASKMAP is enabled at the same time, and enabling it while no layer
        /// has a mask texture is safe rather than merely harmless. The shader
        /// reads masks through lerp(defaultValue, maskValue, hasMask), where
        /// hasMask is the per-layer _LayerHasMask that Unity sets from the
        /// TerrainLayer itself. With no mask assigned it is 0, so smoothness
        /// keeps the per-surface value derived from the spec pair and metallic
        /// keeps its 0 — the 0.5 the shader substitutes for an absent mask never
        /// reaches either. Height blending is behind a different keyword,
        /// _TERRAIN_BLEND_HEIGHT, so this does not switch that on by accident.
        /// </summary>
        private static Material EnsureTerrainMaterial()
        {
            EnsureFolder(DataFolder);

            Shader shader = Shader.Find(TerrainShaderName);
            if (shader == null)
            {
                Debug.LogError($"[Splat] Shader '{TerrainShaderName}' not found; " +
                               "leaving the terrains on whatever material they have.");
                return null;
            }

            var material = AssetDatabase.LoadAssetAtPath<Material>(TerrainMaterialPath);
            bool fresh = material == null;

            if (fresh)
            {
                material = new Material(shader);
                AssetDatabase.CreateAsset(material, TerrainMaterialPath);
            }
            else if (material.shader != shader)
            {
                material.shader = shader;
            }

            foreach (string keyword in RequiredKeywords)
            {
                if (!material.IsKeywordEnabled(keyword))
                    material.EnableKeyword(keyword);
            }

            EditorUtility.SetDirty(material);

            Debug.Log($"[Splat] {(fresh ? "Created" : "Updated")} {TerrainMaterialPath} " +
                      $"({shader.name}); keywords now: " +
                      (material.shaderKeywords.Length > 0
                          ? string.Join(", ", material.shaderKeywords)
                          : "(none)"));

            return material;
        }

        /// <summary>
        /// Points every Terrain component at the project-owned material.
        ///
        /// This is the one thing here that a scene has to be open for. Everything
        /// else writes to the TerrainData assets, which the terrains reference by
        /// GUID, so it reaches them without loading anything — but materialTemplate
        /// lives on the Terrain COMPONENT, not on TerrainData, and there is no
        /// asset-side route to it.
        ///
        /// Only already-loaded scenes are touched. Opening the terrain scene
        /// unprompted would discard whatever else is open and unsaved, which is
        /// not a trade this should make on the user's behalf; if nothing is
        /// found it says so instead. The scene is marked dirty and left to be
        /// saved deliberately, for the same reason.
        /// </summary>
        private static void AssignTerrainMaterial(Material material)
        {
            Terrain[] terrains = Object.FindObjectsByType<Terrain>(FindObjectsSortMode.None);

            if (terrains.Length == 0)
            {
                Debug.LogWarning(
                    "[Splat] No Terrain components in any loaded scene, so the material was " +
                    "built but not assigned. Open the scene holding the terrains and re-run; " +
                    "until then they stay on whatever they reference now.");
                return;
            }

            int changed = 0;
            var dirtyScenes = new HashSet<string>();

            foreach (Terrain terrain in terrains)
            {
                if (terrain.materialTemplate == material)
                    continue;

                Undo.RecordObject(terrain, "Assign terrain material");
                terrain.materialTemplate = material;
                EditorUtility.SetDirty(terrain);
                UnityEditor.SceneManagement.EditorSceneManager.MarkSceneDirty(terrain.gameObject.scene);
                dirtyScenes.Add(terrain.gameObject.scene.name);
                changed++;
            }

            Debug.Log($"[Splat] Terrain material: {changed} of {terrains.Length} component(s) " +
                      $"repointed at {TerrainMaterialPath}" +
                      (changed > 0
                          ? $". Scene(s) {string.Join(", ", dirtyScenes)} are dirty — save to persist."
                          : " (already correct)."));
        }

        private static void EnsureFolder(string folder)
        {
            if (AssetDatabase.IsValidFolder(folder))
                return;

            string[] parts = folder.Split('/');
            string path = parts[0];

            for (int i = 1; i < parts.Length; i++)
            {
                string next = path + "/" + parts[i];
                if (!AssetDatabase.IsValidFolder(next))
                    AssetDatabase.CreateFolder(path, parts[i]);

                path = next;
            }
        }

        // ------------------------------------------------------------------ PNG

        /// <summary>
        /// Decodes an 8-bit RGBA, non-interlaced PNG to top-down rows.
        ///
        /// Deliberately narrow: this reads exactly what dds2png.js's encodePng
        /// writes and refuses anything else, rather than being a general decoder
        /// that guesses. The point of doing it here at all is row order — the
        /// bytes come out in the order the file stores them, so the only place
        /// the vertical convention can change is FlipVertically, instead of
        /// being split between that and Unity's bottom-up texture space.
        /// </summary>
        private static byte[] DecodeRgbaPng(string path, out int width, out int height, out string error)
        {
            width = height = 0;
            error = null;

            byte[] bytes = File.ReadAllBytes(path);
            if (bytes.Length < 8 ||
                bytes[0] != 0x89 || bytes[1] != 0x50 || bytes[2] != 0x4E || bytes[3] != 0x47 ||
                bytes[4] != 0x0D || bytes[5] != 0x0A || bytes[6] != 0x1A || bytes[7] != 0x0A)
            {
                error = "not a PNG (bad signature).";
                return null;
            }

            var idat = new MemoryStream();
            bool sawHeader = false;
            int position = 8;

            while (position + 8 <= bytes.Length)
            {
                int length = ReadBigEndian32(bytes, position);
                int at = position + 8;
                if (length < 0 || at + length + 4 > bytes.Length)
                {
                    error = "truncated chunk.";
                    return null;
                }

                if (IsChunk(bytes, position + 4, 'I', 'H', 'D', 'R'))
                {
                    if (length != 13)
                    {
                        error = $"IHDR is {length} bytes, expected 13.";
                        return null;
                    }

                    width = ReadBigEndian32(bytes, at);
                    height = ReadBigEndian32(bytes, at + 4);
                    int depth = bytes[at + 8], colour = bytes[at + 9], interlace = bytes[at + 12];

                    if (width <= 0 || height <= 0)
                    {
                        error = $"dimensions {width}x{height}.";
                        return null;
                    }

                    if (depth != 8 || colour != 6 || interlace != 0)
                    {
                        error = $"is {depth}-bit colour type {colour} interlace {interlace}; " +
                                "this reader handles 8-bit RGBA non-interlaced only.";
                        return null;
                    }

                    sawHeader = true;
                }
                else if (IsChunk(bytes, position + 4, 'I', 'D', 'A', 'T'))
                {
                    idat.Write(bytes, at, length);
                }
                else if (IsChunk(bytes, position + 4, 'I', 'E', 'N', 'D'))
                {
                    break;
                }

                position = at + length + 4;
            }

            if (!sawHeader)
            {
                error = "no IHDR.";
                return null;
            }

            if (idat.Length < 6)
            {
                error = "no IDAT data.";
                return null;
            }

            byte[] compressed = idat.ToArray();

            // zlib wrapper. .NET Standard 2.1 has DeflateStream but not
            // ZLibStream, so the 2-byte header is stepped over by hand — which
            // means checking it really is one rather than assuming.
            if ((compressed[0] & 0x0F) != 8 ||
                ((compressed[0] << 8) | compressed[1]) % 31 != 0 ||
                (compressed[1] & 0x20) != 0x00)
            {
                error = "IDAT is not a plain zlib deflate stream.";
                return null;
            }

            long rawLength = (long)(width * 4 + 1) * height;
            if (rawLength > int.MaxValue)
            {
                error = "image too large to decode in one buffer.";
                return null;
            }

            var raw = new byte[rawLength];

            using (var input = new MemoryStream(compressed, 2, compressed.Length - 2))
            using (var deflate = new DeflateStream(input, CompressionMode.Decompress))
            {
                int filled = 0;
                while (filled < raw.Length)
                {
                    int read = deflate.Read(raw, filled, raw.Length - filled);
                    if (read <= 0)
                        break;

                    filled += read;
                }

                if (filled != raw.Length)
                {
                    error = $"inflated to {filled} bytes, expected {raw.Length}.";
                    return null;
                }
            }

            return Unfilter(raw, width, height, out error);
        }

        /// <summary>
        /// Reverses PNG's per-scanline filters. encodePng writes filter 0 for
        /// every row, but all five are implemented because a decoder that only
        /// handles the filter it expects fails as corruption rather than as an
        /// unsupported file the day the encoder changes.
        /// </summary>
        private static byte[] Unfilter(byte[] raw, int width, int height, out string error)
        {
            error = null;
            const int bpp = 4;
            int stride = width * bpp;
            var outBytes = new byte[stride * height];

            for (int y = 0; y < height; y++)
            {
                int filter = raw[y * (stride + 1)];
                int source = y * (stride + 1) + 1;
                int destination = y * stride;
                int above = destination - stride;

                for (int i = 0; i < stride; i++)
                {
                    int value = raw[source + i];
                    int left = i >= bpp ? outBytes[destination + i - bpp] : 0;
                    int up = y > 0 ? outBytes[above + i] : 0;
                    int upLeft = y > 0 && i >= bpp ? outBytes[above + i - bpp] : 0;

                    switch (filter)
                    {
                        case 0: break;
                        case 1: value += left; break;
                        case 2: value += up; break;
                        case 3: value += (left + up) / 2; break;
                        case 4: value += Paeth(left, up, upLeft); break;
                        default:
                            error = $"unknown scanline filter {filter} on row {y}.";
                            return null;
                    }

                    outBytes[destination + i] = (byte)value;
                }
            }

            return outBytes;
        }

        private static int Paeth(int a, int b, int c)
        {
            int p = a + b - c;
            int pa = Mathf.Abs(p - a), pb = Mathf.Abs(p - b), pc = Mathf.Abs(p - c);
            if (pa <= pb && pa <= pc) return a;
            return pb <= pc ? b : c;
        }

        private static int ReadBigEndian32(byte[] bytes, int at)
        {
            return (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
        }

        private static bool IsChunk(byte[] bytes, int at, char a, char b, char c, char d)
        {
            return bytes[at] == a && bytes[at + 1] == b && bytes[at + 2] == c && bytes[at + 3] == d;
        }

        // ------------------------------------------------------------- progress

        private static void Progress(string title, string info, float amount)
        {
            if (!Application.isBatchMode)
                EditorUtility.DisplayProgressBar(title, info, amount);
        }

        private static void ClearProgress()
        {
            if (!Application.isBatchMode)
                EditorUtility.ClearProgressBar();
        }
    }
}
