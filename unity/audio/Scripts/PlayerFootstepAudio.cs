using Noth1z1.Movement;
using Noth1z1.Player;
using UnityEngine;

namespace Noth1z1.Audio
{
    /// <summary>
    /// Footsteps, jumps and landings, driven off the movement state.
    ///
    /// ---------------------------------------------------------------------
    /// WHY THIS READS THE CONTROLLER AND TOUCHES NOTHING
    ///
    /// `PlayerMovement` is pure managed code with no hidden inputs, and that is
    /// load-bearing: it is what lets 64 assertions run headlessly and a replay
    /// come back bit-identical. Playing a sound from inside it would put a
    /// Unity call in the middle of the one function that must not have one.
    ///
    /// So this is a separate component that only READS — `Grounded`,
    /// `VerticalVelocity`, `PlanarSpeed`, `Gait`, `Stance` are all already
    /// public on `PlayerController` for the HUD and the animation layer. It
    /// adds no field to the simulation and cannot desynchronise it.
    ///
    /// It runs on EVERY client for EVERY player it can see, owner and remote
    /// alike, because those properties are derived from replicated state on all
    /// of them. On a dedicated server `AudioDirector.Enabled` is false and every
    /// call returns immediately, so this costs a few property reads and nothing
    /// else.
    ///
    /// ---------------------------------------------------------------------
    /// STEPS COME FROM DISTANCE, NOT FROM A TIMER OR AN ANIMATION EVENT
    ///
    /// A timer detaches the cadence from the speed, so a player decelerating
    /// keeps stepping at the sprint rate. Animation events would be exact but
    /// would couple this to clips generated from the MRN decode, and would put
    /// the footstep matrix inside the animation layer's rebuild.
    ///
    /// Distance travelled is what a footstep actually is: a stride is a fixed
    /// length, so a step every `stride` metres gives a cadence that scales with
    /// speed for free and stays right through acceleration. The stride lengths
    /// are set against the measured gait speeds in `docs/movement-model.md` —
    /// sprint 4.75 m/s over a 2.05 m stride is 2.3 steps a second, which is a
    /// run. They are TASTE, not measurement, and are marked as such.
    ///
    /// ---------------------------------------------------------------------
    /// LANDING IS AN EDGE ON `Grounded`, AND THE SPEED MUST BE REMEMBERED
    ///
    /// By the time `Grounded` goes true the vertical velocity has already been
    /// zeroed by the ground contact, so reading it at that moment always gives
    /// roughly nothing and every landing sounds like stepping off a kerb. The
    /// fall speed has to be latched while still in the air.
    /// </summary>
    [RequireComponent(typeof(PlayerController))]
    [DisallowMultipleComponent]
    public sealed class PlayerFootstepAudio : MonoBehaviour
    {
        // ------------------------------------------------------------------
        // Configuration
        // ------------------------------------------------------------------

        [Header("Surfaces")]
        [SerializeField] SurfaceTable _surfaces;

        [Tooltip("What the ground probe may hit. Exclude the player's own layer.")]
        [SerializeField] LayerMask _groundMask = ~0;

        [Header("Stride (taste, not measured — see the class note)")]
        [Tooltip("Metres between footfalls when walking.")]
        [SerializeField] float _walkStride = 1.35f;

        [Tooltip("Metres between footfalls when running.")]
        [SerializeField] float _runStride = 1.85f;

        [Tooltip("Metres between footfalls when sprinting.")]
        [SerializeField] float _sprintStride = 2.05f;

        [Tooltip("Metres between footfalls when crouched. Shorter and quieter.")]
        [SerializeField] float _crouchStride = 1.1f;

        [Tooltip("Below this planar speed nobody is walking, whatever the gait says.")]
        [SerializeField] float _minStepSpeed = 0.35f;

        [Header("Volume")]
        [Tooltip("Crouched footsteps, as a fraction. Prone makes none at all.")]
        [Range(0f, 1f)] [SerializeField] float _crouchVolume = 0.45f;

        [Tooltip("Walking is quieter than running — the source recorded them separately, this trims further.")]
        [Range(0f, 1.5f)] [SerializeField] float _walkVolume = 0.8f;

        [Header("Landing")]
        [Tooltip("Fall speed below which landing is silent. Stepping off a kerb should not thud.")]
        [SerializeField] float _landQuietSpeed = 2.5f;

        [Tooltip("Fall speed at which a landing is at full volume.")]
        [SerializeField] float _landLoudSpeed = 11f;

        [Tooltip("Above this fall speed the body hits the ground as well as the feet.")]
        [SerializeField] float _bodyfallSpeed = 14f;

        // ------------------------------------------------------------------
        // State
        // ------------------------------------------------------------------

        PlayerController _controller;
        Transform _transform;

        Vector3 _lastPosition;
        float _distanceSinceStep;

        bool _wasGrounded = true;

        /// <summary>Downward speed latched while airborne. See the class note.</summary>
        float _fallSpeed;

        void Awake()
        {
            _controller = GetComponent<PlayerController>();
            _transform = transform;
            _lastPosition = _transform.position;

            if (_surfaces == null)
                _surfaces = Resources.Load<SurfaceTable>("Audio/SurfaceTable");
        }

        void Update()
        {
            AudioDirector director = AudioDirector.Instance;
            if (director == null || !director.Enabled) return;

            Vector3 position = _transform.position;

            StepFootfalls(director, position);
            StepGroundContact(director, position);

            _lastPosition = position;
        }

        // ------------------------------------------------------------------

        void StepFootfalls(AudioDirector director, Vector3 position)
        {
            // Planar only: a slope or a lift should not spend stride distance.
            Vector3 delta = position - _lastPosition;
            delta.y = 0f;
            float travelled = delta.magnitude;

            if (!_controller.Grounded || _controller.Stance == PlayerStance.Prone)
            {
                // Airborne or crawling — bank nothing, and start the next step
                // fresh so landing does not immediately fire one.
                _distanceSinceStep = 0f;
                return;
            }

            if (_controller.PlanarSpeed < _minStepSpeed)
            {
                _distanceSinceStep = 0f;
                return;
            }

            _distanceSinceStep += travelled;

            float stride = StrideLength();
            if (_distanceSinceStep < stride) return;

            /* Carry the remainder rather than zeroing it. At a frame rate low
             * enough that one frame covers more than a stride, zeroing loses
             * steps — the cadence would thin out exactly when the frame rate
             * drops, which reads as the audio breaking under load. */
            _distanceSinceStep -= stride;

            SurfaceKind surface = SurfaceResolver.Resolve(_surfaces, position, _groundMask);
            director.PlayAttached(StepId(surface), _transform, StepVolume());
        }

        void StepGroundContact(AudioDirector director, Vector3 position)
        {
            bool grounded = _controller.Grounded;
            float vertical = _controller.VerticalVelocity;

            if (!grounded)
            {
                // Latch the worst downward speed seen this fall.
                if (vertical < 0f) _fallSpeed = Mathf.Max(_fallSpeed, -vertical);

                if (_wasGrounded && vertical > 0.1f)
                {
                    SurfaceKind surface = SurfaceResolver.Resolve(_surfaces, position, _groundMask);
                    director.PlayAttached(FootstepIds.Get(FootstepIds.Action.Jump, surface), _transform);
                    director.PlayAttached("player.jump_exert", _transform, 0.7f);
                }

                _wasGrounded = false;
                return;
            }

            if (!_wasGrounded)
            {
                PlayLanding(director, position);
                _fallSpeed = 0f;
            }

            _wasGrounded = true;
        }

        void PlayLanding(AudioDirector director, Vector3 position)
        {
            if (_fallSpeed < _landQuietSpeed) return;

            float t = Mathf.InverseLerp(_landQuietSpeed, _landLoudSpeed, _fallSpeed);
            SurfaceKind surface = SurfaceResolver.Resolve(_surfaces, position, _groundMask);

            /* Volume rises with the drop and the pitch does not: these are
             * recorded impacts, and pitching them down to suggest weight makes
             * them sound like a different, larger object rather than the same
             * one landing harder. Loudness alone is what changes. */
            director.PlayAttached(FootstepIds.Get(FootstepIds.Action.Land, surface), _transform,
                                  Mathf.Lerp(0.35f, 1f, t));

            if (_fallSpeed >= _bodyfallSpeed)
                director.PlayAttached("player.bodyfall", _transform, Mathf.Lerp(0.5f, 1f, t));
        }

        // ------------------------------------------------------------------

        float StrideLength()
        {
            if (_controller.Stance == PlayerStance.Crouching) return _crouchStride;

            return _controller.Gait switch
            {
                PlayerGait.Walk => _walkStride,
                PlayerGait.Sprint => _sprintStride,
                _ => _runStride,
            };
        }

        float StepVolume()
        {
            if (_controller.Stance == PlayerStance.Crouching) return _crouchVolume;
            return _controller.Gait == PlayerGait.Walk ? _walkVolume : 1f;
        }

        /// <summary>
        /// Walk or run, over the resolved surface.
        ///
        /// Sprint uses the run set: H1Z1 recorded three gaits of footstep, not
        /// four, so a sprint step is a run step at a shorter interval. That is
        /// the source's own arrangement rather than a shortcut.
        /// </summary>
        string StepId(SurfaceKind surface)
        {
            FootstepIds.Action action =
                _controller.Gait == PlayerGait.Walk || _controller.Stance == PlayerStance.Crouching
                    ? FootstepIds.Action.Walk
                    : FootstepIds.Action.Run;

            return FootstepIds.Get(action, surface);
        }
    }
}
