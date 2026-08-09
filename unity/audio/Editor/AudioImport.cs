using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using Noth1z1.Audio;
using UnityEditor;
using UnityEngine;

namespace Noth1z1.EditorTools.Audio
{
    /// <summary>
    /// Brings the decoded H1Z1 audio into the project and builds the assets the
    /// runtime asks for.
    ///
    ///     Noth1z1 > Audio > Import Audio
    ///     -executeMethod Noth1z1.EditorTools.Audio.AudioImport.RunBatch
    ///
    /// The pipeline in front of this is Node, and it must have run:
    ///
    ///     node extract-audio.js        13 Wwise banks out of the .pack files
    ///     node extract-wem.js          4,608 media, named from SoundbanksInfo
    ///     node wem2wav.js --dir ...    IMA ADPCM -> 16-bit PCM
    ///     node bnk-events.js           the event graph, 885 events
    ///     node build-audio-map.js      -> audio-import.json, which this reads
    ///
    /// ---------------------------------------------------------------------
    /// IDEMPOTENT, AND IN PLACE
    ///
    /// Re-running must be free and must not break anything already pointing at
    /// these assets. Two rules follow, and the second one has bitten this repo
    /// before on the mesh importers:
    ///
    ///   - A clip is copied only when it is absent or the decoded source is
    ///     newer. A full re-import of 1,151 files is otherwise several minutes
    ///     of Unity re-encoding audio that has not changed.
    ///   - A `SoundEvent` that already exists is MUTATED, never re-created.
    ///     `AssetDatabase.CreateAsset` over an occupied path issues a new GUID,
    ///     which would orphan every scene reference and every entry in the
    ///     SoundBank — the same trap `ZoneModelLibrary` documents for meshes.
    ///
    /// ---------------------------------------------------------------------
    /// THE BANK LIVES IN RESOURCES, DELIBERATELY
    ///
    /// `AudioDirector` loads it by path so a scene needs no serialized
    /// reference to it. That matters because the director is installed into
    /// several scenes and a rebuilt bank must reach all of them without each
    /// scene being opened and re-saved — the same reasoning that makes the HUD
    /// a prefab instance rather than a copy per scene.
    /// </summary>
    public static class AudioImport
    {
        static string ManifestPath => ForgeLightPaths.Combine("audio", "audio-import.json");
        const string AudioRoot = "Assets/H1Z1/Audio";
        const string EventFolder = AudioRoot + "/Events";
        const string ResourceFolder = "Assets/Resources/Audio";
        const string BankPath = ResourceFolder + "/SoundBank.asset";
        const string SurfaceTablePath = ResourceFolder + "/SurfaceTable.asset";
        const string ReportPath = "reports/audio-import.json";

        [MenuItem("Noth1z1/Audio/Import Audio", priority = 100)]
        public static void Run() => Import(interactive: true);

        /// <summary>Batch entry point. Never opens a dialog.</summary>
        public static void RunBatch() => Import(interactive: false);

        // ------------------------------------------------------------------

        sealed class Stats
        {
            public int SoundsWritten;
            public int SoundsCreated;
            public int ClipsCopied;
            public int ClipsSkipped;
            public int ClipsMissing;
            public long BytesCopied;
            public readonly List<string> Problems = new List<string>();
        }

        static void Import(bool interactive)
        {
            if (!File.Exists(ManifestPath))
            {
                Fail(interactive,
                    $"No import manifest at {ManifestPath}.\n\n" +
                    "Run the Node pipeline first:\n" +
                    "  node extract-audio.js\n  node extract-wem.js\n" +
                    "  node wem2wav.js --dir <wem> --out <wav>\n" +
                    "  node bnk-events.js\n  node build-audio-map.js");
                return;
            }

            AudioImportManifest manifest;
            try
            {
                manifest = JsonUtility.FromJson<AudioImportManifest>(File.ReadAllText(ManifestPath));
            }
            catch (Exception e)
            {
                Fail(interactive, $"Could not read {ManifestPath}: {e.Message}");
                return;
            }

            if (manifest == null || manifest.sounds == null || manifest.sounds.Length == 0)
            {
                Fail(interactive, $"{ManifestPath} holds no sounds. Re-run build-audio-map.js.");
                return;
            }

            var stats = new Stats();
            var sounds = new List<SoundEvent>(manifest.sounds.Length);

            EnsureFolder(AudioRoot);
            EnsureFolder(EventFolder);
            EnsureFolder(ResourceFolder);

            /* THREE PASSES, AND THE SPLIT IS NOT OPTIONAL.
             *
             * `StartAssetEditing` DEFERS every import to the matching
             * `StopAssetEditing`, so inside that block an asset just written to
             * disk does not exist in the database yet — and
             * `AssetImporter.GetAtPath` returns NULL for it. Applying the
             * compression settings in the same pass as the copy therefore
             * silently applies nothing at all: the first run reported 1,155
             * files that "did not import as audio" while cheerfully writing 404
             * MB of correctly copied, entirely unconfigured WAV.
             *
             * The failure has the shape this repo keeps meeting — everything
             * reports success and the setting never reaches the asset — so the
             * phases are separated by what each one NEEDS rather than by what
             * is convenient:
             *
             *   1. copy         no database at all, so batch it
             *   2. settings     needs the assets to exist; batched too, so the
             *                   1,155 re-encodes happen in one go
             *   3. build        needs the FINAL clips, to reference them
             */
            AssetDatabase.StartAssetEditing();
            try
            {
                for (int i = 0; i < manifest.sounds.Length; i++)
                {
                    if (ReportProgress(interactive, "Copying clips", manifest, i))
                    {
                        stats.Problems.Add("cancelled by the user");
                        break;
                    }

                    CopyClips(manifest, manifest.sounds[i], stats);
                }
            }
            finally
            {
                AssetDatabase.StopAssetEditing();
                if (interactive) EditorUtility.ClearProgressBar();
            }

            AssetDatabase.Refresh();

            // 2. Compression, load type and mono. The assets exist now.
            AssetDatabase.StartAssetEditing();
            try
            {
                for (int i = 0; i < manifest.sounds.Length; i++)
                {
                    if (ReportProgress(interactive, "Configuring clips", manifest, i)) break;
                    ApplyImportSettings(manifest.sounds[i], stats);
                }
            }
            finally
            {
                AssetDatabase.StopAssetEditing();
                if (interactive) EditorUtility.ClearProgressBar();
            }

            AssetDatabase.Refresh();

            // 3. The assets that reference them.
            for (int i = 0; i < manifest.sounds.Length; i++)
            {
                SoundEvent built = BuildSoundEvent(manifest, manifest.sounds[i], stats);
                if (built != null) sounds.Add(built);
            }

            SoundBank bank = BuildBank(sounds);
            SurfaceTable table = EnsureSurfaceTable();

            AssetDatabase.SaveAssets();
            AssetDatabase.Refresh();

            WriteReport(manifest, stats, bank, table);

            string summary =
                $"{stats.SoundsWritten} sound event(s) ({stats.SoundsCreated} new)\n" +
                $"{stats.ClipsCopied} clip(s) copied, {stats.ClipsSkipped} already current, {stats.ClipsMissing} missing\n" +
                $"{stats.BytesCopied / 1048576f:F1} MB written\n" +
                $"bank: {(bank != null ? bank.Count : 0)} sound(s)";

            if (stats.Problems.Count > 0)
                summary += $"\n\n{stats.Problems.Count} problem(s) — see {ReportPath}";

            Debug.Log($"[AudioImport] {summary.Replace("\n", "  |  ")}");
            if (interactive) EditorUtility.DisplayDialog("Import Audio", summary, "OK");
        }

        // ------------------------------------------------------------------
        // Clips
        // ------------------------------------------------------------------

        static void CopyClips(AudioImportManifest manifest, AudioImportManifest.Sound entry, Stats stats)
        {
            if (entry.clips == null) return;

            foreach (string relative in entry.clips)
            {
                string source = Path.Combine(manifest.wavRoot, relative.Replace('/', Path.DirectorySeparatorChar));
                string destination = ProjectPathFor(entry, relative);

                if (!File.Exists(source))
                {
                    stats.ClipsMissing++;
                    stats.Problems.Add($"{entry.id}: no decoded source at {source}");
                    continue;
                }

                string absoluteDestination = ToAbsolute(destination);
                Directory.CreateDirectory(Path.GetDirectoryName(absoluteDestination));

                /* Copy only when the source is newer, so a re-run of a pipeline
                 * that changed nothing costs no re-encoding. Compared on write
                 * time rather than on content because the decoder is
                 * deterministic — identical input gives an identical file, so a
                 * newer timestamp is the only way the bytes can have moved. */
                bool needsCopy = true;
                if (File.Exists(absoluteDestination))
                {
                    DateTime sourceTime = File.GetLastWriteTimeUtc(source);
                    DateTime destTime = File.GetLastWriteTimeUtc(absoluteDestination);
                    needsCopy = sourceTime > destTime;
                }

                if (!needsCopy)
                {
                    stats.ClipsSkipped++;
                    continue;
                }

                File.Copy(source, absoluteDestination, overwrite: true);
                stats.ClipsCopied++;
                stats.BytesCopied += new FileInfo(absoluteDestination).Length;

                // No ImportAsset here: it would be deferred to StopAssetEditing
                // anyway, and the Refresh that follows this pass picks up every
                // new file for the price of one scan.
            }
        }

        /// <summary>Applies the settings for every clip of one sound.</summary>
        static void ApplyImportSettings(AudioImportManifest.Sound entry, Stats stats)
        {
            if (entry.clips == null) return;

            foreach (string relative in entry.clips)
                ApplyImportSettings(ProjectPathFor(entry, relative), entry, stats);
        }

        /// <summary>
        /// Shows progress and reports whether the user cancelled.
        /// Silent outside the Editor UI, so batch runs never block on a dialog.
        /// </summary>
        static bool ReportProgress(bool interactive, string title, AudioImportManifest manifest, int index)
        {
            if (!interactive) return false;

            return EditorUtility.DisplayCancelableProgressBar(
                title,
                $"{manifest.sounds[index].id}  ({index + 1}/{manifest.sounds.Length})",
                (index + 1f) / manifest.sounds.Length);
        }

        /// <summary>
        /// Applies the per-category compression and load type.
        ///
        /// `preloadAudioData` is a field of <see cref="AudioImporterSampleSettings"/>
        /// and NOT of the importer — it moved, and setting the old one does not
        /// exist to be caught by the compiler in the way a renamed property
        /// would be. Streaming music must not preload; everything else should,
        /// or the first shot of a gunfight is silent while its clip loads.
        /// </summary>
        static void ApplyImportSettings(string assetPath, AudioImportManifest.Sound entry, Stats stats)
        {
            var importer = AssetImporter.GetAtPath(assetPath) as AudioImporter;
            if (importer == null)
            {
                stats.Problems.Add($"{entry.id}: {assetPath} did not import as audio");
                return;
            }

            AudioClipLoadType loadType = ParseLoadType(entry.loadType);
            AudioCompressionFormat compression = ParseCompression(entry.compression);

            AudioImporterSampleSettings settings = importer.defaultSampleSettings;
            settings.loadType = loadType;
            settings.compressionFormat = compression;
            settings.quality = Mathf.Clamp01(entry.quality <= 0f ? 0.7f : entry.quality);
            settings.preloadAudioData = loadType != AudioClipLoadType.Streaming;

            bool changed =
                importer.defaultSampleSettings.loadType != settings.loadType ||
                importer.defaultSampleSettings.compressionFormat != settings.compressionFormat ||
                !Mathf.Approximately(importer.defaultSampleSettings.quality, settings.quality) ||
                importer.defaultSampleSettings.preloadAudioData != settings.preloadAudioData ||
                importer.forceToMono != entry.forceMono ||
                importer.loadInBackground != (loadType == AudioClipLoadType.Streaming);

            if (!changed) return;

            importer.defaultSampleSettings = settings;
            importer.forceToMono = entry.forceMono;

            // Streaming clips are long; loading one on the main thread stalls
            // the frame that starts the music.
            importer.loadInBackground = loadType == AudioClipLoadType.Streaming;

            importer.SaveAndReimport();
        }

        // ------------------------------------------------------------------
        // Assets
        // ------------------------------------------------------------------

        static SoundEvent BuildSoundEvent(AudioImportManifest manifest, AudioImportManifest.Sound entry, Stats stats)
        {
            string path = $"{EventFolder}/{entry.id}.asset";

            var sound = AssetDatabase.LoadAssetAtPath<SoundEvent>(path);
            bool created = sound == null;

            if (created)
            {
                sound = ScriptableObject.CreateInstance<SoundEvent>();
                AssetDatabase.CreateAsset(sound, path);
                stats.SoundsCreated++;
            }

            sound.Id = entry.id;
            sound.Bus = ParseBus(entry.bus);
            sound.Volume = entry.volume <= 0f ? 1f : entry.volume;
            sound.PitchMin = entry.pitchMin <= 0f ? 1f : entry.pitchMin;
            sound.PitchMax = entry.pitchMax <= 0f ? 1f : entry.pitchMax;
            sound.Spatial = Mathf.Clamp01(entry.spatial);
            sound.MinDistance = Mathf.Max(0.01f, entry.minDistance);
            sound.MaxDistance = Mathf.Max(sound.MinDistance + 0.01f, entry.maxDistance);
            sound.Loop = entry.loop;
            sound.Cooldown = entry.cooldown;
            sound.Priority = PriorityFor(entry.category);

            sound.Layers = BuildLayers(manifest, entry, stats);

            EditorUtility.SetDirty(sound);
            stats.SoundsWritten++;

            return sound;
        }

        /// <summary>
        /// Slices the flat clip list back into layers using `layerSizes`.
        ///
        /// A clip that failed to load is dropped from its layer rather than left
        /// as a null entry: a null in `Variants` is a one-in-N chance of a
        /// silent shot, which is far harder to diagnose than a missing layer.
        /// </summary>
        static SoundEvent.Layer[] BuildLayers(AudioImportManifest manifest, AudioImportManifest.Sound entry, Stats stats)
        {
            var layers = new List<SoundEvent.Layer>();

            if (entry.clips == null || entry.layerSizes == null) return layers.ToArray();

            int cursor = 0;
            foreach (int size in entry.layerSizes)
            {
                var variants = new List<AudioClip>(size);

                for (int i = 0; i < size && cursor < entry.clips.Length; i++, cursor++)
                {
                    string assetPath = ProjectPathFor(entry, entry.clips[cursor]);
                    var clip = AssetDatabase.LoadAssetAtPath<AudioClip>(assetPath);

                    if (clip == null)
                    {
                        stats.Problems.Add($"{entry.id}: {assetPath} did not load as an AudioClip");
                        continue;
                    }

                    variants.Add(clip);
                }

                if (variants.Count > 0)
                    layers.Add(new SoundEvent.Layer { Variants = variants.ToArray(), Volume = 1f });
            }

            if (layers.Count == 0)
                stats.Problems.Add($"{entry.id}: resolved to no playable layers");

            return layers.ToArray();
        }

        static SoundBank BuildBank(List<SoundEvent> sounds)
        {
            var bank = AssetDatabase.LoadAssetAtPath<SoundBank>(BankPath);

            if (bank == null)
            {
                bank = ScriptableObject.CreateInstance<SoundBank>();
                AssetDatabase.CreateAsset(bank, BankPath);
            }

            sounds.Sort((a, b) => string.CompareOrdinal(a.Id, b.Id));
            bank.Sounds = sounds.ToArray();
            bank.Invalidate();

            EditorUtility.SetDirty(bank);
            return bank;
        }

        /// <summary>
        /// Creates the surface table with its default rules, once.
        ///
        /// Only ever created, never overwritten — the rules are a heuristic that
        /// is expected to be corrected by hand as the world reveals what it
        /// actually names things, and an importer that reset them every run
        /// would erase that work silently. Delete the asset to get the defaults
        /// back.
        ///
        /// ORDER MATTERS: the first match wins, so `metal_grate` must precede
        /// `metal` or every grate in the map reads as sheet metal.
        /// </summary>
        static SurfaceTable EnsureSurfaceTable()
        {
            var table = AssetDatabase.LoadAssetAtPath<SurfaceTable>(SurfaceTablePath);
            if (table != null) return table;

            table = ScriptableObject.CreateInstance<SurfaceTable>();

            table.TerrainRules = new[]
            {
                Rule("asphalt", SurfaceKind.Concrete),
                Rule("concrete", SurfaceKind.Concrete),
                Rule("river", SurfaceKind.Water),
                Rule("puddle", SurfaceKind.WaterShallow),
                Rule("grass", SurfaceKind.Grass),
                Rule("deciduous", SurfaceKind.Grass),
                Rule("pineforest", SurfaceKind.Grass),
                Rule("pine_needles", SurfaceKind.Grass),
                Rule("rock", SurfaceKind.Concrete),
                Rule("gravel", SurfaceKind.Dirt),
                Rule("rubble", SurfaceKind.Dirt),
                Rule("debris", SurfaceKind.Dirt),
                Rule("snow", SurfaceKind.Dirt),
                Rule("dirt", SurfaceKind.Dirt),
            };

            table.PropRules = new[]
            {
                // Specific before general — see the note above.
                Rule("chain", SurfaceKind.ChainLink),
                Rule("barbed", SurfaceKind.BarbedWire),
                Rule("razorwire", SurfaceKind.BarbedWire),
                Rule("grate", SurfaceKind.MetalGrate),
                Rule("catwalk", SurfaceKind.MetalGrate),
                Rule("ladder", SurfaceKind.MetalGrate),
                Rule("container", SurfaceKind.MetalHollow),
                Rule("dumpster", SurfaceKind.MetalHollow),
                Rule("trailer", SurfaceKind.MetalHollow),
                Rule("silo", SurfaceKind.MetalHollow),
                Rule("watertower", SurfaceKind.MetalHollow),
                Rule("hesco", SurfaceKind.Dirt),

                Rule("water", SurfaceKind.Water),
                Rule("lake", SurfaceKind.Water),
                Rule("pool", SurfaceKind.Water),

                Rule("road", SurfaceKind.Concrete),
                Rule("sidewalk", SurfaceKind.Concrete),
                Rule("kerb", SurfaceKind.Concrete),
                Rule("curb", SurfaceKind.Concrete),
                Rule("walkway", SurfaceKind.Concrete),
                Rule("driveway", SurfaceKind.Concrete),
                Rule("parking", SurfaceKind.Concrete),
                Rule("stair", SurfaceKind.Concrete),
                Rule("foundation", SurfaceKind.Concrete),
                Rule("structures", SurfaceKind.Concrete),
                Rule("building", SurfaceKind.Concrete),
                Rule("hospital", SurfaceKind.Concrete),
                Rule("firestation", SurfaceKind.Concrete),
                Rule("bridge", SurfaceKind.Concrete),

                Rule("cabin", SurfaceKind.Wood),
                Rule("porch", SurfaceKind.Wood),
                Rule("deck", SurfaceKind.Wood),
                Rule("plank", SurfaceKind.Wood),
                Rule("wood", SurfaceKind.Wood),
                Rule("shed", SurfaceKind.Wood),
                Rule("barn", SurfaceKind.Wood),
                Rule("pallet", SurfaceKind.Wood),
                Rule("crate", SurfaceKind.Wood),
                Rule("fence_tall", SurfaceKind.Wood),
                Rule("picket", SurfaceKind.Wood),

                Rule("metal", SurfaceKind.Metal),
                Rule("steel", SurfaceKind.Metal),
                Rule("pipe", SurfaceKind.Metal),
                Rule("vehicle", SurfaceKind.Metal),
                Rule("sedan", SurfaceKind.Metal),
                Rule("pickup", SurfaceKind.Metal),
                Rule("truck", SurfaceKind.Metal),
                Rule("bus", SurfaceKind.Metal),
                Rule("car", SurfaceKind.Metal),

                Rule("flora", SurfaceKind.Grass),
                Rule("bush", SurfaceKind.Grass),
                Rule("hedge", SurfaceKind.Grass),
                Rule("grass", SurfaceKind.Grass),
            };

            table.Fallback = SurfaceKind.Dirt;

            AssetDatabase.CreateAsset(table, SurfaceTablePath);
            EditorUtility.SetDirty(table);
            return table;
        }

        static SurfaceTable.Rule Rule(string pattern, SurfaceKind kind)
            => new SurfaceTable.Rule { Pattern = pattern, Kind = kind };

        // ------------------------------------------------------------------
        // Helpers
        // ------------------------------------------------------------------

        static string ProjectPathFor(AudioImportManifest.Sound entry, string relativeWav)
        {
            string folder = string.IsNullOrEmpty(entry.folder) ? "Misc" : entry.folder;

            /* Flattened to a basename inside the category folder rather than
             * mirroring the Wwise tree. The authored paths repeat their bank and
             * a `SFX/` root on every file, so mirroring gives
             * `Audio/Weapons/Weapons/SFX/Weapons/...`, and the basenames are
             * already unique — they carry Wwise's own content hash. */
            return $"{AudioRoot}/{folder}/{Path.GetFileName(relativeWav)}";
        }

        static string ToAbsolute(string assetPath)
        {
            string projectRoot = Path.GetDirectoryName(Application.dataPath);
            return Path.Combine(projectRoot, assetPath.Replace('/', Path.DirectorySeparatorChar));
        }

        static void EnsureFolder(string assetFolder)
        {
            if (AssetDatabase.IsValidFolder(assetFolder)) return;

            string parent = Path.GetDirectoryName(assetFolder).Replace('\\', '/');
            string leaf = Path.GetFileName(assetFolder);

            if (!string.IsNullOrEmpty(parent) && !AssetDatabase.IsValidFolder(parent)) EnsureFolder(parent);

            AssetDatabase.CreateFolder(parent, leaf);
        }

        static AudioClipLoadType ParseLoadType(string value) => value switch
        {
            "Streaming" => AudioClipLoadType.Streaming,
            "DecompressOnLoad" => AudioClipLoadType.DecompressOnLoad,
            _ => AudioClipLoadType.CompressedInMemory,
        };

        static AudioCompressionFormat ParseCompression(string value) => value switch
        {
            "PCM" => AudioCompressionFormat.PCM,
            "ADPCM" => AudioCompressionFormat.ADPCM,
            _ => AudioCompressionFormat.Vorbis,
        };

        static AudioBus ParseBus(string value) => value switch
        {
            "music" => AudioBus.Music,
            "ui" => AudioBus.Ui,
            "weapons" => AudioBus.Weapons,
            "player" => AudioBus.Player,
            "ambience" => AudioBus.Ambience,
            "voice" => AudioBus.Voice,
            _ => AudioBus.Sfx,
        };

        /// <summary>
        /// Lower plays first when the pool runs out. Music and the interface
        /// must never be the thing that gets stolen; ambience is the first to go.
        /// </summary>
        static int PriorityFor(string category) => category switch
        {
            "music" => 0,
            "ui" => 32,
            "weapon" => 64,
            "player" => 96,
            "footstep" => 128,
            "impact" => 128,
            "ambience" => 200,
            _ => 128,
        };

        // ------------------------------------------------------------------

        /// <summary>
        /// Machine-readable metrics, per the project rule that a number which
        /// only ever appeared in a console cannot be compared against the next
        /// run.
        ///
        /// Hand-built JSON rather than `JsonUtility.ToJson`, which cannot write
        /// a list of strings at the top level of a nested object cleanly and
        /// would need a wrapper class per shape.
        /// </summary>
        static void WriteReport(AudioImportManifest manifest, Stats stats, SoundBank bank, SurfaceTable table)
        {
            var json = new StringBuilder();
            json.AppendLine("{");
            json.AppendLine($"  \"generated\": \"{DateTime.UtcNow:o}\",");
            json.AppendLine($"  \"manifest\": \"{manifest.generated}\",");
            json.AppendLine($"  \"soundsInManifest\": {manifest.sounds.Length},");
            json.AppendLine($"  \"soundEventsWritten\": {stats.SoundsWritten},");
            json.AppendLine($"  \"soundEventsCreated\": {stats.SoundsCreated},");
            json.AppendLine($"  \"clipsCopied\": {stats.ClipsCopied},");
            json.AppendLine($"  \"clipsAlreadyCurrent\": {stats.ClipsSkipped},");
            json.AppendLine($"  \"clipsMissing\": {stats.ClipsMissing},");
            json.AppendLine($"  \"bytesCopied\": {stats.BytesCopied},");
            json.AppendLine($"  \"bankSounds\": {(bank != null ? bank.Count : 0)},");
            json.AppendLine($"  \"surfaceRules\": {(table != null ? table.PropRules.Length + table.TerrainRules.Length : 0)},");
            json.AppendLine($"  \"problemCount\": {stats.Problems.Count},");
            json.AppendLine("  \"problems\": [");

            for (int i = 0; i < stats.Problems.Count; i++)
            {
                string escaped = stats.Problems[i].Replace("\\", "\\\\").Replace("\"", "\\\"");
                json.AppendLine($"    \"{escaped}\"{(i + 1 < stats.Problems.Count ? "," : string.Empty)}");
            }

            json.AppendLine("  ]");
            json.AppendLine("}");

            string projectRoot = Path.GetDirectoryName(Application.dataPath);
            string path = Path.Combine(projectRoot, ReportPath.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            File.WriteAllText(path, json.ToString(), Encoding.UTF8);
        }

        static void Fail(bool interactive, string message)
        {
            Debug.LogError($"[AudioImport] {message}");
            if (interactive) EditorUtility.DisplayDialog("Import Audio", message, "OK");
        }
    }
}
