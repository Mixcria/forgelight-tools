using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// One playable sound, generated from a Wwise event by the audio importer.
    ///
    /// ---------------------------------------------------------------------
    /// WHY THIS HAS LAYERS AND NOT JUST A CLIP LIST
    ///
    /// H1Z1 does not author a gunshot as a sound. It authors it as several
    /// sounds that play AT ONCE — for the AK-47: the near report, the distant
    /// tail, the mechanical action of the bolt, a low thump and the shell
    /// casing hitting the ground — with five separate takes recorded under most
    /// of them so no two shots are identical.
    ///
    /// Flattening that to one array of 51 clips and picking one is the obvious
    /// shape and it is wrong in a way you can hear: most shots would play only
    /// their own ejected casing. So a <see cref="SoundEvent"/> is a list of
    /// <see cref="Layer"/>s, every one of which sounds, and each layer holds the
    /// takes IT chooses between.
    ///
    /// A one-shot UI click is the degenerate case: one layer, one clip. Nothing
    /// special-cases it.
    ///
    /// ---------------------------------------------------------------------
    /// This asset is GENERATED. Fix the importer or `audio-map.json`, not the
    /// asset — a hand edit is erased by the next import and hides whatever
    /// produced it. Same rule as every other generated asset under
    /// <c>Assets/H1Z1/</c>.
    /// </summary>
    [CreateAssetMenu(menuName = "Noth1z1/Audio/Sound Event", fileName = "SoundEvent")]
    public sealed class SoundEvent : ScriptableObject
    {
        /// <summary>
        /// One simultaneous element of the sound, and the takes it varies over.
        ///
        /// A serializable class rather than a nested array because Unity cannot
        /// serialise a jagged array — which is the same limitation, from the
        /// other side, that shapes the importer's JSON.
        /// </summary>
        [System.Serializable]
        public sealed class Layer
        {
            [Tooltip("Alternative recordings of this layer. One is chosen per play.")]
            public AudioClip[] Variants = new AudioClip[0];

            [Tooltip("Gain for this layer alone, on top of the event's volume.")]
            [Range(0f, 2f)] public float Volume = 1f;

            /// <summary>The last variant played, so a repeat never picks it twice running.</summary>
            [System.NonSerialized] public int LastIndex = -1;
        }

        [Header("Identity")]
        [Tooltip("Game-side key, e.g. 'weapon.ak47.fire'. The runtime asks for this string.")]
        public string Id;

        [Tooltip("Which Wwise event this came from. Provenance — nothing reads it at runtime.")]
        public string SourceEvent;

        [Header("Playback")]
        public Layer[] Layers = new Layer[0];

        [Tooltip("Mixer bus. Decides which volume slider this obeys.")]
        public AudioBus Bus = AudioBus.Sfx;

        [Range(0f, 2f)] public float Volume = 1f;

        [Tooltip("Pitch is randomised in this range. 1,1 disables it.")]
        [Range(0.25f, 3f)] public float PitchMin = 1f;
        [Range(0.25f, 3f)] public float PitchMax = 1f;

        [Header("Space")]
        [Tooltip("0 plays flat in both ears; 1 positions it in the world.")]
        [Range(0f, 1f)] public float Spatial = 1f;

        [Tooltip("Full volume within this radius, in metres.")]
        public float MinDistance = 1f;

        [Tooltip("Silent past this radius, in metres. A rifle report carries most of a kilometre.")]
        public float MaxDistance = 60f;

        [Header("Behaviour")]
        [Tooltip("Held open until stopped. Breathing, ambience and engines.")]
        public bool Loop;

        [Tooltip("Seconds before this id may retrigger. Stops a per-frame caller machine-gunning it.")]
        public float Cooldown;

        [Tooltip("Lower plays first when voices run out. Music and the local player's own gun sit high.")]
        [Range(0, 256)] public int Priority = 128;

        /// <summary>True when there is anything at all to play.</summary>
        public bool HasAudio
        {
            get
            {
                if (Layers == null) return false;

                for (int i = 0; i < Layers.Length; i++)
                {
                    Layer layer = Layers[i];
                    if (layer != null && layer.Variants != null && layer.Variants.Length > 0) return true;
                }

                return false;
            }
        }

        /// <summary>
        /// Picks a take from a layer, never the same one twice in a row.
        ///
        /// Plain <c>Random</c> is correct here and is NOT a breach of the
        /// project's no-unsynced-randomness rule: that rule protects the
        /// movement simulation, where a divergent draw rubber-bands a player.
        /// Nothing in this file feeds the simulation, and two peers hearing
        /// different takes of the same footstep is the intended behaviour.
        ///
        /// The no-repeat is what makes a 15-take footstep set sound like 15
        /// takes. Uniform sampling repeats about one step in fifteen, and a
        /// doubled footstep is more noticeable than the absence of variety —
        /// the ear hears it as a stutter rather than as chance.
        /// </summary>
        public AudioClip PickVariant(Layer layer)
        {
            if (layer == null || layer.Variants == null || layer.Variants.Length == 0) return null;
            if (layer.Variants.Length == 1) return layer.Variants[0];

            int index = Random.Range(0, layer.Variants.Length);
            if (index == layer.LastIndex)
                index = (index + 1) % layer.Variants.Length;

            layer.LastIndex = index;
            return layer.Variants[index];
        }

        public float PickPitch()
        {
            return Mathf.Approximately(PitchMin, PitchMax) ? PitchMin : Random.Range(PitchMin, PitchMax);
        }
    }
}
