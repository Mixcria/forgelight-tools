using System.Collections.Generic;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// The music: what is playing, and how one cue gives way to the next.
    ///
    /// ---------------------------------------------------------------------
    /// WHY MUSIC IS NOT JUST ANOTHER LOOPING SOUND
    ///
    /// Two things separate it. First, only one piece may play at a time, and
    /// starting a second has to stop the first — a one-shot director has no
    /// notion of that and would happily stack the menu theme under the match
    /// music. Second, a cut is audible: music is the one sound the ear is
    /// actively following, so a hard stop reads as a fault where a hard stop on
    /// a footstep reads as nothing at all.
    ///
    /// So this owns exactly one voice for the current cue, crossfades on
    /// change, and separately allows STINGERS — short cues that play over the
    /// bed rather than replacing it, which is what a victory or elimination
    /// flourish is.
    ///
    /// ---------------------------------------------------------------------
    /// LAYERED CUES
    ///
    /// The parachuting music is authored as three layers meant to sound
    /// together, and `music.parachuting` resolves to all three. Layers of a
    /// LOOP have to start on the same frame or they phase, and
    /// <see cref="AudioDirector.PlayLoop"/> deliberately takes only the first
    /// layer for that reason. <see cref="PlayLayered"/> is the caller that
    /// knows the layers belong together and starts them as a group.
    ///
    /// ---------------------------------------------------------------------
    /// SURVIVES A SCENE LOAD
    ///
    /// The menu and the game are different scenes, and music that stops at the
    /// boundary is worse than no music. This object marks itself
    /// DontDestroyOnLoad, and so must the AudioDirector it plays through — the
    /// installer does both.
    /// </summary>
    [DisallowMultipleComponent]
    public sealed class MusicDirector : MonoBehaviour
    {
        [Tooltip("Seconds to fade one cue out and the next in.")]
        [SerializeField] float _crossfade = 1.5f;

        [Tooltip("Overall music gain, on top of the Music bus.")]
        [Range(0f, 1f)] [SerializeField] float _volume = 1f;

        static MusicDirector _instance;
        public static MusicDirector Instance => _instance;

        /// <summary>The cue currently playing, or null.</summary>
        public string Current { get; private set; }

        readonly List<int> _currentHandles = new List<int>();
        readonly List<int> _fadingHandles = new List<int>();

        float _fadeInProgress;
        float _fadeOutProgress;
        bool _fading;

        void Awake()
        {
            if (_instance != null && _instance != this)
            {
                Destroy(gameObject);
                return;
            }

            _instance = this;
            DontDestroyOnLoad(gameObject);
        }

        void OnDestroy()
        {
            if (_instance == this) _instance = null;
        }

        // ------------------------------------------------------------------

        /// <summary>
        /// Starts a cue, crossfading out whatever was playing.
        ///
        /// Asking for the cue that is already playing does NOTHING, which is
        /// what makes this safe to call from a state machine every time it
        /// re-enters a state. Without that, returning to the menu from a submenu
        /// would restart the theme from the top.
        /// </summary>
        public void Play(string id, bool layered = false)
        {
            if (Current == id && _currentHandles.Count > 0) return;

            AudioDirector director = AudioDirector.Instance;
            if (director == null || !director.Enabled) return;

            BeginFadeOut(director);

            Current = id;
            _currentHandles.Clear();

            if (string.IsNullOrEmpty(id)) return;

            if (layered) PlayLayered(director, id);
            else
            {
                int handle = director.PlayLoop(id, null, 0f);
                if (handle != 0) _currentHandles.Add(handle);
            }

            _fadeInProgress = 0f;
            _fading = true;
        }

        /// <summary>Stops the music, fading out.</summary>
        public void Stop()
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            BeginFadeOut(director);
            Current = null;
            _currentHandles.Clear();
            _fading = true;
        }

        /// <summary>
        /// Plays a short cue OVER the current one — a victory flourish, an
        /// elimination sting — without disturbing it.
        ///
        /// A one-shot rather than a loop, so it needs no handle and cannot be
        /// left running.
        /// </summary>
        public void Stinger(string id)
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            director.Play2D(id, _volume);
        }

        // ------------------------------------------------------------------

        /// <summary>
        /// Starts every layer of a cue at once.
        ///
        /// The layers of `music.parachuting` are one performance recorded in
        /// parts; they must begin on the same frame. Starting them through
        /// separate <see cref="AudioDirector.PlayLoop"/> calls in one loop body
        /// does that — Unity begins them on the same audio buffer — whereas
        /// starting one and adding another later phases them permanently.
        /// </summary>
        void PlayLayered(AudioDirector director, string id)
        {
            SoundEvent sound = director.Bank != null ? director.Bank.Find(id) : null;
            if (sound == null) return;

            for (int i = 0; i < sound.Layers.Length; i++)
            {
                SoundEvent.Layer layer = sound.Layers[i];
                if (layer == null || layer.Variants == null || layer.Variants.Length == 0) continue;

                int handle = director.PlayLoopClip(sound, layer.Variants[0], null, 0f);
                if (handle != 0) _currentHandles.Add(handle);
            }
        }

        void BeginFadeOut(AudioDirector director)
        {
            // Anything already fading is cut: two overlapping fades is three
            // pieces of music at once, which is worse than the cut it avoids.
            for (int i = 0; i < _fadingHandles.Count; i++) director.Stop(_fadingHandles[i]);

            _fadingHandles.Clear();
            _fadingHandles.AddRange(_currentHandles);
            _fadeOutProgress = 0f;
        }

        void Update()
        {
            if (!_fading) return;

            AudioDirector director = AudioDirector.Instance;
            if (director == null) return;

            float step = _crossfade <= 0f ? 1f : Time.unscaledDeltaTime / _crossfade;

            // Out.
            if (_fadingHandles.Count > 0)
            {
                _fadeOutProgress = Mathf.Min(1f, _fadeOutProgress + step);
                float gain = (1f - _fadeOutProgress) * _volume;

                for (int i = 0; i < _fadingHandles.Count; i++)
                    director.SetLoopVolume(_fadingHandles[i], gain);

                if (_fadeOutProgress >= 1f)
                {
                    for (int i = 0; i < _fadingHandles.Count; i++) director.Stop(_fadingHandles[i]);
                    _fadingHandles.Clear();
                }
            }

            // In.
            if (_currentHandles.Count > 0)
            {
                _fadeInProgress = Mathf.Min(1f, _fadeInProgress + step);
                float gain = _fadeInProgress * _volume;

                for (int i = 0; i < _currentHandles.Count; i++)
                    director.SetLoopVolume(_currentHandles[i], gain);
            }

            if (_fadingHandles.Count == 0 && (_currentHandles.Count == 0 || _fadeInProgress >= 1f))
                _fading = false;
        }
    }
}
