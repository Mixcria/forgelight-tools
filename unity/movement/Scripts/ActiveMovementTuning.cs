namespace Noth1z1.Movement
{
    /// <summary>
    /// The tuning the controller hands to <see cref="PlayerMovement.Move"/> each
    /// tick, and the one place in movement code where a mutable static is
    /// allowed to exist.
    ///
    /// CLAUDE.md and <see cref="PlayerMoveState"/> both name statics as hidden
    /// inputs that break reconciliation, so this needs justifying rather than
    /// waving through. The justification is that the mutation is compiled out of
    /// anything that is not the Editor:
    ///
    ///   In a player build there is no setter at all. <see cref="Value"/> is
    ///   <see cref="MovementTuning.Default"/> for the entire process lifetime,
    ///   which makes it a constant read — exactly what the old <c>const</c>
    ///   fields were, with the same guarantees. Client and server cannot
    ///   disagree because neither can change it.
    ///
    ///   In the Editor the setter exists and the value is genuinely mutable,
    ///   which is the dev-only path the tuning window drives.
    ///
    /// So the hidden-input rule is not being relaxed for shipping code; it is
    /// being suspended for a tool. What that costs while the tool is in use is
    /// worth knowing precisely, because both effects look like bugs:
    ///
    ///   A change invalidates prediction history. Fish-Net replays
    ///   unacknowledged inputs after every reconcile, and a replay that runs
    ///   under tuning the original tick did not use produces a different answer.
    ///   Expect one correction pop on the tick you drag a slider. It settles by
    ///   itself and is not a desync.
    ///
    ///   The static is per process, so a ParrelSync clone has its own copy.
    ///   Tuning the main Editor moves the host's simulation and leaves the
    ///   clone's untouched, and because the server is authoritative the clone
    ///   will fight its own mispredictions for as long as the two disagree. Load
    ///   the same preset in both windows before reading anything into how it
    ///   feels — the presets live under ProjectSettings/, which ParrelSync
    ///   symlinks, so both editors see the same files.
    ///
    /// Neither is worth engineering away for a dev tool. Shipping tuning through
    /// the replicate payload so a replay carries the values it ran under would
    /// fix both, and it would cost every player 28 bytes a tick forever to
    /// support something no player can do.
    /// </summary>
    public static class ActiveMovementTuning
    {
        private static MovementTuning _value = MovementTuning.Default;

        /// <summary>
        /// Read once per tick by the controller and passed into Move by value.
        ///
        /// Read once, not per use: a torn read is impossible here anyway, since
        /// Editor GUI and the network tick are both on the main thread, but
        /// reading it a single time at the top of the tick is what makes that
        /// obvious to the next reader instead of something they have to prove.
        /// </summary>
        public static MovementTuning Value => _value;

#if UNITY_EDITOR
        /// <summary>
        /// Editor-only. Replaces the live tuning; see the caveats on the class.
        ///
        /// Sanitizes rather than trusting the caller, because the tuning window
        /// can load JSON that a human has edited by hand.
        ///
        /// This deliberately has no counterpart in a build. To promote a tuning
        /// you like into shipping code, use the window's "Copy as C#" button and
        /// paste the result over <see cref="MovementTuning.Default"/> — that
        /// keeps builds on a constant read with no file IO and no way for a
        /// client to run different numbers than the server.
        /// </summary>
        public static void SetForTuning(MovementTuning value)
        {
            _value = value.Sanitize();
        }

        /// <summary>
        /// Editor-only. Restores the compiled-in defaults.
        ///
        /// Static state survives leaving play mode but not a domain reload, so
        /// this exists to make "back to known-good" an explicit action rather
        /// than something achieved by recompiling and hoping.
        /// </summary>
        public static void ResetToDefault()
        {
            _value = MovementTuning.Default;
        }
#endif
    }
}
