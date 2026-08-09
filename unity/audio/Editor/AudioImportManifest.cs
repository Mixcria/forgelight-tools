using System;

namespace Noth1z1.EditorTools.Audio
{
    /// <summary>
    /// The shape of `audio-import.json`, exactly as `build-audio-map.js` writes
    /// it.
    ///
    /// ---------------------------------------------------------------------
    /// WHY IT IS FLAT
    ///
    /// `JsonUtility` is the only JSON reader this project has — Newtonsoft
    /// would be a `Packages/manifest.json` change and those are ask-first — and
    /// it cannot deserialise a dictionary, a jagged array, or a top-level array.
    /// The layer structure is naturally a list of lists, so it is carried as one
    /// flat <see cref="Sound.clips"/> array plus <see cref="Sound.layerSizes"/>
    /// giving the boundaries: sizes {5,5,8} means clips 0-4 are layer one,
    /// 5-9 are layer two, 10-17 are layer three.
    ///
    /// Field names are lowercase to match the JSON. `JsonUtility` matches by
    /// name and is silent about a field it cannot find — a renamed field
    /// deserialises as zero or null and the importer reports "no clips" rather
    /// than "wrong key", so the names here are load-bearing.
    /// </summary>
    [Serializable]
    public sealed class AudioImportManifest
    {
        public string generated;
        public string wavRoot;
        public int soundCount;
        public int clipCount;
        public Bus[] buses;
        public Sound[] sounds;

        [Serializable]
        public sealed class Bus
        {
            public string id;
            public string label;
            public float @default;
        }

        [Serializable]
        public sealed class Sound
        {
            public string id;
            public string category;
            public string folder;
            public string bus;

            public float spatial;
            public float volume;
            public float pitchMin;
            public float pitchMax;
            public float minDistance;
            public float maxDistance;
            public bool loop;
            public float cooldown;

            public string compression;
            public float quality;
            public string loadType;
            public bool forceMono;

            /// <summary>Clip counts per simultaneous layer. Sums to clips.Length.</summary>
            public int[] layerSizes;

            /// <summary>Paths relative to <see cref="wavRoot"/>, layer by layer.</summary>
            public string[] clips;
        }
    }
}
