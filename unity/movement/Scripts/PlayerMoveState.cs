using FishNet.Object.Prediction;
using UnityEngine;

namespace Noth1z1.Movement
{
    /// <summary>
    /// The complete simulation state of one player at one tick.
    ///
    /// "Complete" is the load-bearing word: if a value affects the outcome of
    /// <see cref="PlayerMovement.Move"/>, it must live here. Anything the move
    /// function reads from elsewhere (a MonoBehaviour field, a static, the
    /// transform) is a hidden input, and hidden inputs are exactly what break
    /// reconciliation — the server would replay a tick and get a different
    /// answer than the client did.
    ///
    /// This is the reconcile half of Fish-Net's prediction pair. The server
    /// sends it back as the authoritative snapshot; the client snaps to it and
    /// replays every input it has not yet had acknowledged on top.
    ///
    /// Which fields genuinely have to be here is narrower than it looks, and the
    /// test is "does it carry across ticks", not "does Move touch it":
    ///
    ///   Position, Velocity   carried — integrated every tick
    ///   Grounded             carried — gates the jump branch
    ///   Stance               carried — selects speed, capsule and legality
    ///   StanceHeight         carried — a transition is mid-flight across ticks
    ///   Stamina, Exhausted   carried — accumulate and gate sprint
    ///   RegenDelay           carried — counts down across ticks
    ///   Yaw, Pitch           NOT carried; overwritten from input every tick
    ///
    /// Yaw is kept anyway because the reconcile writes the transform and it costs
    /// four bytes; Pitch likewise, for aim.
    ///
    /// The bools and the stance are the ones to respect: they are carried values
    /// that SELECT BRANCHES, so a client/server disagreement makes the replay
    /// take a different path rather than merely land slightly off — which is the
    /// classic prediction desync and the hardest kind to read from a symptom. A
    /// stance that disagrees produces a different speed, a different capsule
    /// height and a different answer to whether a jump was allowed, all at once.
    ///
    /// Gait is deliberately absent, because it is derivable from this state plus
    /// the tick's input and nothing else. See <see cref="PlayerGait"/>.
    /// </summary>
    public struct PlayerMoveState : IReconcileData
    {
        public Vector3 Position;
        public Vector3 Velocity;
        public float Yaw;
        public float Pitch;
        public bool Grounded;

        /// <summary>
        /// The stance the player is in, or — while a change is in progress — the
        /// one they are moving TOWARDS.
        ///
        /// Storing the destination rather than the origin is what makes the
        /// transition interruptible without extra state: a player who releases
        /// crouch halfway down simply gets a new destination, and
        /// <see cref="StanceHeight"/> continues from wherever it had reached.
        /// </summary>
        public PlayerStance Stance;

        /// <summary>
        /// Current capsule height in metres, which lags <see cref="Stance"/>
        /// while a change is in progress and equals it otherwise.
        ///
        /// This is the transition, and it is stored as the height itself rather
        /// than as a progress fraction or a remaining-ticks counter. Two reasons,
        /// both about interruption: a fraction is meaningless once the
        /// destination changes mid-transition, and a height can be handed
        /// straight to <see cref="MovementTuning.VolumeForHeight"/> without
        /// needing to know where it started.
        ///
        /// It also has to be here rather than derived because it is genuinely
        /// continuous state — the capsule must grow smoothly, or the tick a
        /// transition completes would jump the volume and could eject the player
        /// through a ceiling.
        /// </summary>
        public float StanceHeight;

        /// <summary>Remaining stamina, 0 to <see cref="MovementTuning.StaminaMax"/>.</summary>
        public float Stamina;

        /// <summary>
        /// True once stamina has run out, until enough has been recovered to
        /// sprint again. Carried because it is hysteresis — see
        /// <see cref="MovementTuning.ExhaustedRecoverFraction"/> — and hysteresis
        /// is by definition a memory of how the boundary was crossed.
        /// </summary>
        public bool Exhausted;

        /// <summary>
        /// Seconds still to wait before stamina starts recovering. Counted down
        /// rather than compared against a timestamp, because a timestamp would
        /// mean reading a clock and the tick supplies dt.
        /// </summary>
        public float RegenDelay;

        /// <summary>
        /// Assigned by Fish-Net, never by us. Identifies which tick this
        /// snapshot describes so the client knows how far to rewind.
        /// </summary>
        private uint _tick;

        public uint GetTick() => _tick;
        public void SetTick(uint value) => _tick = value;

        /// <summary>
        /// Nothing to release; all fields are value types. See the matching note
        /// on <see cref="PlayerTickInput.Dispose"/>.
        /// </summary>
        public void Dispose() { }
    }
}
