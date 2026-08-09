using FishNet.Object.Prediction;

namespace Noth1z1.Movement
{
    /// <summary>
    /// One tick's worth of player intent. This is the ONLY thing a client is
    /// allowed to send: intent, never outcome. There is no position, velocity,
    /// or damage field here by design — the server derives all of that.
    ///
    /// This is the replicate half of Fish-Net's prediction pair: the owner
    /// builds one per tick, Fish-Net ships it to the server and keeps a local
    /// copy so the same input can be replayed during a reconcile. Every field
    /// below is a primitive so Fish-Net's codegen can serialize it without help.
    ///
    /// ---------------------------------------------------------------------
    /// EVERY FIELD IS A LEVEL, NEVER AN EDGE
    ///
    /// The rule this struct is built on, and the reason
    /// <see cref="DesiredStance"/> is shaped the way it is. A reconcile replays
    /// stored inputs, so an input that describes a CHANGE is applied more than
    /// once and the state diverges by however many times it was replayed. An
    /// input that describes a STATE is idempotent under replay.
    ///
    /// Look angles were already absolute degrees rather than mouse deltas for
    /// this reason. Stance is the same problem wearing different clothes: H1Z1
    /// binds crouch as a hold AND a toggle, and prone as a toggle only, so the
    /// owner has to resolve keys into an absolute desired stance locally and send
    /// that. A "toggle prone" bit on the wire would flip prone on every replayed
    /// tick.
    ///
    /// <see cref="Jump"/> is the one field that looks like an exception and is
    /// not: it is the LEVEL "jump is wanted on this tick", which the owner
    /// computes by OR-ing the held key with a latch of any press seen since the
    /// last tick. Replaying it re-attempts the same jump from the same state and
    /// gets the same answer, because whether it succeeds is decided by
    /// Grounded and stamina in the state rather than by the bit itself.
    /// </summary>
    public struct PlayerTickInput : IReplicateData
    {
        /// <summary>Strafe axis, -1 (left) to 1 (right). A/D.</summary>
        public float MoveX;

        /// <summary>Forward axis, -1 (back) to 1 (forward). W/S.</summary>
        public float MoveZ;

        /// <summary>
        /// Absolute look angles in degrees, not per-frame mouse deltas.
        /// Absolute is what makes reconciliation cheap: replaying a tick with
        /// the same absolute yaw always produces the same facing, whereas
        /// replaying accumulated deltas drifts as soon as one tick is dropped
        /// or reordered.
        /// </summary>
        public float Yaw;

        public float Pitch;

        /// <summary>
        /// Sprint is wanted. Whether it is GRANTED depends on stance, stamina and
        /// direction, all of which are decided in
        /// <see cref="PlayerMovement.ResolveGait"/> from the state — so this stays
        /// a request and the server stays the authority on it.
        /// </summary>
        public bool Sprint;

        /// <summary>
        /// The slow walk is wanted. Beats <see cref="Sprint"/> if both arrive, so
        /// that a stuck sprint key cannot override a deliberate walk.
        /// </summary>
        public bool Walk;

        /// <summary>Jump is wanted on this tick. A level, not an edge — see the class note.</summary>
        public bool Jump;

        /// <summary>
        /// Which stance the player wants to be in, absolute. Resolved on the
        /// owner from its hold and toggle keys; see <see cref="StanceRequest"/>
        /// for why this cannot be a toggle bit.
        /// </summary>
        public StanceRequest DesiredStance;

        /// <summary>
        /// Assigned by Fish-Net when the data is queued, never by us. It is what
        /// lets a reconcile line a stored input back up with the tick it belongs
        /// to, which is the whole basis of replaying unacknowledged inputs.
        /// </summary>
        private uint _tick;

        public uint GetTick() => _tick;
        public void SetTick(uint value) => _tick = value;

        /// <summary>
        /// Nothing to release: every field is a value type. Fish-Net still calls
        /// this, so it has to exist, and it becomes real work the moment this
        /// struct grows a reference type — which is a reason not to let it.
        /// </summary>
        public void Dispose() { }
    }
}
