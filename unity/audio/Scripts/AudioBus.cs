using System;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// The volume groups, named after H1Z1's own buses where one exists.
    ///
    /// Eleven of the twenty-two bus names in `Init.bnk` were recovered by
    /// hashing candidate names against the ids the bank stores — Master Audio
    /// Bus, Music, UI, Ambience, Vehicles, Zombie, Explosions, Reverb,
    /// Breathing, Reactions — so these are the game's groupings rather than
    /// ones invented here. The rest of that list is folded into Sfx.
    /// </summary>
    public enum AudioBus
    {
        Sfx = 0,
        Music = 1,
        Ui = 2,
        Weapons = 3,
        Player = 4,
        Ambience = 5,
        Voice = 6,
    }

    /// <summary>
    /// Per-bus volume, persisted, with no AudioMixer required.
    ///
    /// ---------------------------------------------------------------------
    /// WHY NOT AN AUDIOMIXER ASSET
    ///
    /// A `.mixer` cannot be authored from script — Unity exposes no public API
    /// for creating mixer groups, and the internal one would have to be reached
    /// by reflection. This project's rule is that generated content is built by
    /// an idempotent script and that scene and asset YAML is never hand-written,
    /// so a mixer would have to be a manual step that nothing could re-create.
    ///
    /// So the buses are arithmetic: a gain per bus, multiplied into the voice
    /// when it starts. That gives the volume sliders, the persistence and the
    /// grouping, and gives up effects and ducking. If a mixer is added later,
    /// <see cref="AudioDirector"/> takes an optional `AudioMixerGroup` per bus
    /// and routes to it — the arithmetic here stays as the fallback.
    ///
    /// Values are LINEAR, not decibels, because they multiply an AudioSource's
    /// own linear volume. A slider that reads 0.5 is half amplitude.
    /// </summary>
    [Serializable]
    public sealed class AudioVolumeSettings
    {
        const string PrefsPrefix = "noth1z1.audio.";

        [Range(0f, 1f)] public float Master = 1f;
        [Range(0f, 1f)] public float Sfx = 1f;
        [Range(0f, 1f)] public float Music = 0.7f;
        [Range(0f, 1f)] public float Ui = 0.9f;
        [Range(0f, 1f)] public float Weapons = 1f;
        [Range(0f, 1f)] public float Player = 1f;
        [Range(0f, 1f)] public float Ambience = 0.8f;
        [Range(0f, 1f)] public float Voice = 1f;

        public float Gain(AudioBus bus)
        {
            float bank = bus switch
            {
                AudioBus.Music => Music,
                AudioBus.Ui => Ui,
                AudioBus.Weapons => Weapons,
                AudioBus.Player => Player,
                AudioBus.Ambience => Ambience,
                AudioBus.Voice => Voice,
                _ => Sfx,
            };

            return Master * bank;
        }

        public void Set(AudioBus bus, float value)
        {
            value = Mathf.Clamp01(value);
            switch (bus)
            {
                case AudioBus.Music: Music = value; break;
                case AudioBus.Ui: Ui = value; break;
                case AudioBus.Weapons: Weapons = value; break;
                case AudioBus.Player: Player = value; break;
                case AudioBus.Ambience: Ambience = value; break;
                case AudioBus.Voice: Voice = value; break;
                default: Sfx = value; break;
            }
        }

        public float Get(AudioBus bus) => bus switch
        {
            AudioBus.Music => Music,
            AudioBus.Ui => Ui,
            AudioBus.Weapons => Weapons,
            AudioBus.Player => Player,
            AudioBus.Ambience => Ambience,
            AudioBus.Voice => Voice,
            _ => Sfx,
        };

        public void Load()
        {
            Master = PlayerPrefs.GetFloat(PrefsPrefix + "master", Master);
            Sfx = PlayerPrefs.GetFloat(PrefsPrefix + "sfx", Sfx);
            Music = PlayerPrefs.GetFloat(PrefsPrefix + "music", Music);
            Ui = PlayerPrefs.GetFloat(PrefsPrefix + "ui", Ui);
            Weapons = PlayerPrefs.GetFloat(PrefsPrefix + "weapons", Weapons);
            Player = PlayerPrefs.GetFloat(PrefsPrefix + "player", Player);
            Ambience = PlayerPrefs.GetFloat(PrefsPrefix + "ambience", Ambience);
            Voice = PlayerPrefs.GetFloat(PrefsPrefix + "voice", Voice);
        }

        public void Save()
        {
            PlayerPrefs.SetFloat(PrefsPrefix + "master", Master);
            PlayerPrefs.SetFloat(PrefsPrefix + "sfx", Sfx);
            PlayerPrefs.SetFloat(PrefsPrefix + "music", Music);
            PlayerPrefs.SetFloat(PrefsPrefix + "ui", Ui);
            PlayerPrefs.SetFloat(PrefsPrefix + "weapons", Weapons);
            PlayerPrefs.SetFloat(PrefsPrefix + "player", Player);
            PlayerPrefs.SetFloat(PrefsPrefix + "ambience", Ambience);
            PlayerPrefs.SetFloat(PrefsPrefix + "voice", Voice);
            PlayerPrefs.Save();
        }
    }
}
