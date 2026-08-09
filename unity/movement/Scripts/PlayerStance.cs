namespace Noth1z1.Movement
{
    /// <summary>
    /// Standing, crouching or prone. One of the two axes of H1Z1's locomotion —
    /// the other is <see cref="PlayerGait"/> — and the one that changes the
    /// player's collision volume.
    ///
    /// The set is three because the source animation container has exactly three
    /// and no more: `Male_Empty_Walk*` / `Run*` / `Sprint*` at standing height,
    /// `Male_Empty_Crouch*`, and `Male_Prone_Empty_Passive_Crawl_*`. Measured
    /// head heights on frame 0 separate them cleanly — 1.65m, 1.10m and 0.25m —
    /// which is also where <see cref="MovementTuning"/>'s capsule heights come
    /// from rather than from taste. See docs/movement-model.md.
    ///
    /// Stored in <see cref="PlayerMoveState"/> as a byte, because it is carried
    /// across ticks and selects branches: a client and server that disagree about
    /// stance disagree about speed, capsule height and whether a jump is legal,
    /// so it has to travel in the reconcile rather than be re-derived.
    /// </summary>
    public enum PlayerStance : byte
    {
        Standing = 0,
        Crouching = 1,
        Prone = 2,
    }

    /// <summary>
    /// Which of the three locomotion speeds the player is asking for while
    /// standing. Crouch and prone have exactly one gait each, which is not a
    /// simplification: the container ships `CrouchWalk`, `CrouchStrafe` and
    /// `CrouchBackPedal` and no crouch-run or crouch-sprint, and `Crawl` in
    /// eight directions and nothing else.
    ///
    /// Deliberately NOT stored in <see cref="PlayerMoveState"/>. Unlike stance,
    /// gait is a pure function of this tick's input and the stance and stamina
    /// already in the state, so carrying it would mean storing something
    /// derivable — and a stored copy can disagree with the derivation, which is
    /// the class of bug that only shows up during a reconcile replay.
    /// </summary>
    public enum PlayerGait : byte
    {
        /// <summary>Not moving.</summary>
        Idle = 0,

        /// <summary>The slow, deliberate walk the Walk key selects.</summary>
        Walk = 1,

        /// <summary>The default gait with no modifier held.</summary>
        Run = 2,

        /// <summary>Forward-only, stamina-limited.</summary>
        Sprint = 3,
    }

    /// <summary>
    /// Which stance the owner is asking to be in. Sent as a level every tick
    /// rather than as a press.
    ///
    /// That distinction is the whole reason this type exists. H1Z1 binds crouch
    /// as both a hold (`Crouch`) and a toggle (`CrouchToggle`), and prone only as
    /// a toggle (`ProneToggle`) — checked against the shipped
    /// InputProfile_Default.xml. A toggle is edge-triggered local UI state, and
    /// an edge cannot be replayed: if the input for a tick said "toggle", then
    /// replaying that tick during a reconcile would toggle a second time and the
    /// player would end up in the opposite stance from the server.
    ///
    /// So the owner resolves its keys — hold, toggle, and the release of a hold —
    /// into an absolute desired stance, and that absolute value is what goes on
    /// the wire. Replaying it is idempotent. This is the same rule
    /// <see cref="PlayerTickInput"/> already applies to look angles, which are
    /// sent as absolute degrees rather than mouse deltas, and for the same
    /// reason.
    /// </summary>
    public enum StanceRequest : byte
    {
        Standing = 0,
        Crouching = 1,
        Prone = 2,
    }
}
