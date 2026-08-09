using Noth1z1.Player;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// Breathing, pain and death — the sounds the body makes.
    ///
    /// ---------------------------------------------------------------------
    /// BREATHING FOLLOWS STAMINA, WHICH IS ALREADY PREDICTED
    ///
    /// `PlayerMoveState.Stamina` is part of the simulation — it gates sprinting,
    /// so the owner predicts it and the server reconciles it — and
    /// `PlayerController.StaminaFraction` exposes it for the HUD. Reading the
    /// same value here means the breathing changes on the frame sprinting
    /// actually becomes impossible, rather than a round trip later.
    ///
    /// CLAUDE.md makes that point about the stamina BAR and it applies with more
    /// force to the breath: a bar that lags is a cosmetic annoyance, but a
    /// player who is audibly exhausted while still sprinting is telling the
    /// listener something false.
    ///
    /// Four recorded intensities exist (`slow`, `med`, `fast`, `exhausted`), so
    /// this is a state machine over stamina rather than a volume curve. The
    /// thresholds have hysteresis: without it a player hovering at a boundary
    /// restarts the loop several times a second, which is far more noticeable
    /// than a late transition.
    ///
    /// ---------------------------------------------------------------------
    /// THE LOCAL PLAYER HEARS THEIR OWN BREATH, EVERYONE ELSE HEARS IT NEARBY
    ///
    /// One component, one sound, spatialised — so an enemy sprinting round a
    /// corner is audible, which is a real part of how H1Z1 plays. The owner's
    /// own breath is played at the same 3D position, which is their own head,
    /// so it is simply always close.
    /// </summary>
    [RequireComponent(typeof(PlayerController))]
    [DisallowMultipleComponent]
    public sealed class PlayerBodyAudio : MonoBehaviour
    {
        [Header("Breathing thresholds (fraction of stamina remaining)")]
        [Tooltip("Above this, breathing is silent.")]
        [Range(0f, 1f)] [SerializeField] float _slowAbove = 0.85f;

        [Range(0f, 1f)] [SerializeField] float _medAbove = 0.55f;
        [Range(0f, 1f)] [SerializeField] float _fastAbove = 0.25f;

        [Tooltip("Stamina must move this far past a threshold before the state changes back. " +
                 "Without it a player resting at a boundary retriggers the loop several times a second.")]
        [Range(0f, 0.3f)] [SerializeField] float _hysteresis = 0.06f;

        [Header("Volume")]
        [Range(0f, 1f)] [SerializeField] float _breathVolume = 0.8f;

        enum Breath { None, Slow, Med, Fast, Exhausted }

        PlayerController _controller;
        PlayerResources _resources;

        Breath _breath = Breath.None;
        int _breathHandle;

        float _lastHealth = -1f;

        void Awake()
        {
            _controller = GetComponent<PlayerController>();
            _resources = GetComponent<PlayerResources>();
        }

        void OnEnable()
        {
            if (_resources != null) _resources.HealthChanged += OnHealthChanged;
        }

        void OnDisable()
        {
            if (_resources != null) _resources.HealthChanged -= OnHealthChanged;
            StopBreath();
        }

        void Update()
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null || !director.Enabled) return;

            StepBreathing(director);
        }

        // ------------------------------------------------------------------

        void StepBreathing(AudioDirector director)
        {
            Breath wanted = ResolveBreath(_controller.StaminaFraction, _controller.Exhausted);
            if (wanted == _breath)
            {
                /* A loop voice can be lost — stolen at a scene change, or ended
                 * if the clip was not seamless — so it is restarted. Stopped
                 * first, because starting over the top would strand the old
                 * handle: its voice stays Reserved and never comes back to the
                 * pool, and after a few sprints there are no loop voices left. */
                if (_breath != Breath.None && !director.IsPlaying(_breathHandle))
                {
                    StopBreath();
                    StartBreath(director, _breath);
                }

                return;
            }

            StopBreath();
            _breath = wanted;

            if (wanted != Breath.None) StartBreath(director, wanted);
        }

        /// <summary>
        /// Which recording the current stamina calls for.
        ///
        /// The hysteresis is applied asymmetrically: it is easy to get MORE out
        /// of breath and harder to calm down. That is both how recovery feels
        /// and what keeps the state from oscillating while stamina regenerates
        /// slowly through a threshold.
        /// </summary>
        Breath ResolveBreath(float stamina, bool exhausted)
        {
            if (exhausted) return Breath.Exhausted;

            float bias = _breath switch
            {
                Breath.Exhausted => _hysteresis,
                Breath.Fast => _hysteresis,
                Breath.Med => _hysteresis,
                _ => 0f,
            };

            if (stamina >= _slowAbove + bias) return Breath.None;
            if (stamina >= _medAbove + bias) return Breath.Slow;
            if (stamina >= _fastAbove + bias) return Breath.Med;
            return Breath.Fast;
        }

        void StartBreath(AudioDirector director, Breath breath)
        {
            string id = breath switch
            {
                Breath.Slow => "player.breathing.slow",
                Breath.Med => "player.breathing.med",
                Breath.Fast => "player.breathing.fast",
                Breath.Exhausted => "player.breathing.exhausted",
                _ => null,
            };

            if (id == null) return;
            _breathHandle = director.PlayLoop(id, transform, _breathVolume);
        }

        void StopBreath()
        {
            AudioDirector director = AudioDirector.Instance;
            if (director != null) director.Stop(_breathHandle);
            _breathHandle = 0;
        }

        // ------------------------------------------------------------------

        /// <summary>
        /// Pain and death, from the health SyncVar's own change event.
        ///
        /// Health is NOT predicted — CLAUDE.md is explicit that it feeds nothing
        /// in the move function, so it is a plain SyncVar and arrives from the
        /// server. That makes `HealthChanged` the right and only edge: it fires
        /// on every peer at the moment the authoritative value moves, so the
        /// grunt is heard when the damage was actually dealt rather than when a
        /// client guessed it might have been.
        /// </summary>
        void OnHealthChanged(float current, float max)
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null || !director.Enabled) return;

            bool first = _lastHealth < 0f;
            float previous = _lastHealth;
            _lastHealth = current;

            // The initial value is a spawn, not a wound.
            if (first) return;

            if (current <= 0f && previous > 0f)
            {
                director.PlayAttached("player.death", transform);

                bool local = _controller != null && _controller.IsOwner;
                if (local) director.Play2D("ui.death");

                StopBreath();
                _breath = Breath.None;
                return;
            }

            if (current >= previous) return;

            /* Two sounds for one event, and they are different sounds on
             * purpose: `Play_2D_Player_Damage` is what YOU hear when you are
             * hit, `Play_3D_Player_Damage` is what the people around you hear.
             * The source separated them, so being shot is unmistakable to the
             * victim without being equally loud to everyone nearby. */
            if (_controller != null && _controller.IsOwner) director.Play2D("player.damage_self");
            else director.PlayAttached("player.damage_other", transform);

            director.PlayAttached("player.hit_reaction", transform, 0.8f);
        }
    }
}
