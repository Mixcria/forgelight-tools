using UnityEngine;

namespace Noth1z1.Movement
{
    /// <summary>What a sweep ran into.</summary>
    public struct MovementHit
    {
        /// <summary>Surface normal at the contact, unit length.</summary>
        public Vector3 Normal;

        /// <summary>Distance travelled before contact, along the sweep direction.</summary>
        public float Distance;
    }

    /// <summary>
    /// The player's collision shape for one tick: a capsule, sized for whatever
    /// stance they are in.
    ///
    /// An ARGUMENT to every query rather than state on the collider, and that is
    /// the whole design of this type. Stance changes the capsule — 1.80m standing
    /// against 0.50m prone — so a collider that remembered its own height would
    /// answer queries about whatever stance was set last. During a reconcile
    /// replay that is the *current* stance, not the stance of the tick being
    /// replayed, so a player who crouched would have their earlier standing ticks
    /// re-simulated with a crouched capsule. That is a hidden input in exactly
    /// the sense <see cref="IMovementCollider"/> and PlayerMoveState warn about,
    /// and it presents as rubber-banding only when a stance change happens under
    /// latency — which is to say, almost never in the Editor.
    ///
    /// Passing it in means the shape is derived from the replayed state every
    /// time, so a replay of tick N queries the capsule of tick N.
    ///
    /// ---------------------------------------------------------------------
    /// The origin is the standing capsule's centre, and it does not move
    ///
    /// <see cref="PlayerMoveState.Position"/> keeps meaning what it meant before
    /// stances existed: the centre of the STANDING capsule. Crouching does not
    /// move it. Instead the shorter capsule is built upward from the same feet,
    /// which is what <see cref="CentreOffsetY"/> encodes — the offset from the
    /// origin to this stance's capsule centre, and 0 for standing.
    ///
    /// The alternative, redefining the origin as the feet, is tidier in the
    /// abstract and was rejected: it would move the spawn seeding, the camera
    /// boom height and the graphical child's offset all at once, none of which
    /// can be verified without opening the Editor. Keeping the origin fixed means
    /// standing behaviour is bit-for-bit what it was.
    ///
    /// The important property either way is that the FEET stay put when the
    /// capsule shrinks. Shrinking about the centre would lift the feet off the
    /// ground on the tick you crouch, and the ground probe would then drop you.
    /// </summary>
    public readonly struct MovementVolume
    {
        public readonly float Radius;
        public readonly float Height;

        /// <summary>
        /// Offset along Y from <see cref="PlayerMoveState.Position"/> to this
        /// capsule's centre. Zero for standing, negative for the shorter stances.
        /// </summary>
        public readonly float CentreOffsetY;

        public MovementVolume(float radius, float height, float centreOffsetY)
        {
            Radius = radius;
            Height = height;
            CentreOffsetY = centreOffsetY;
        }

        /// <summary>
        /// The capsule's true vertical half-extent, which is NOT half its height.
        ///
        /// <c>max(height/2, radius)</c>, because below twice the radius a Unity
        /// capsule stops being a capsule and is a SPHERE of that radius, with the
        /// height field ignored entirely. The prone stance is deliberately in that
        /// region, so this is the normal case here rather than an edge one.
        ///
        /// <see cref="MovementTuning.RadiusFor"/> caps the radius at half the height
        /// so the two agree at every stance, which makes this equal to height/2 in
        /// practice. It is still written as the max: the guarantee lives in the
        /// tuning, and geometry that silently depends on a guarantee made elsewhere
        /// is how the prone fall-through happened the first time.
        /// </summary>
        public float HalfExtent => Mathf.Max(Height * 0.5f, Radius);

        /// <summary>World Y of the capsule's underside, for an origin at <paramref name="originY"/>.</summary>
        public float BaseY(float originY) => originY + CentreOffsetY - HalfExtent;

        /// <summary>World Y of the capsule's crown, for an origin at <paramref name="originY"/>.</summary>
        public float TopY(float originY) => originY + CentreOffsetY + HalfExtent;

        /// <summary>
        /// The region that has to be CLEAR for a player occupying
        /// <paramref name="current"/> to grow into <paramref name="target"/>,
        /// as a capsule to test for overlaps. Returns false when there is nothing
        /// new to test.
        ///
        /// ---------------------------------------------------------------------
        /// WHY THIS IS SHARED CODE AND NOT A LINE INSIDE Fits()
        ///
        /// It used to be a line inside <c>CapsuleMovementCollider.Fits</c>, and the
        /// self-check's stub world answered the same question its own way — a
        /// ceiling comparison that never built this volume at all. So the suite
        /// asserted "standing up from prone works in the open" and passed, while the
        /// real collider refused every stand-up on the map. That is the same failure
        /// docs/movement-model.md already records once: a hand-written world is a
        /// SECOND IMPLEMENTATION OF THE GEOMETRY, and a test only checks what its
        /// stub does not also get wrong.
        ///
        /// One function, called by both, removes the possibility rather than
        /// documenting it. It is also pure and takes no collider, so the assertions
        /// can test the geometry DIRECTLY, without a world of any kind in the way.
        ///
        /// ---------------------------------------------------------------------
        /// THE REGION IS BOUNDED BY THE TWO TOP SURFACES, AND THAT IS THE FIX
        ///
        /// Only the part of the target the player does not already occupy can block
        /// them. Testing the whole target volume is not a conservative
        /// simplification but simply wrong: a player is standing ON the ground, so
        /// the ground overlaps the bottom of any target capsule and standing up
        /// would be refused everywhere on the map.
        ///
        /// The tractable version of "the part that is new" is the slab between the
        /// TOP SURFACE of the current volume and the TOP SURFACE of the target. The
        /// previous code used the upper SPHERE CENTRES instead, and for an ordinary
        /// capsule the difference is invisible — the centre sits one radius below
        /// the crown and the probe's own radius puts it back.
        ///
        /// It is not invisible for a degenerate one. Prone is a sphere: 0.50m tall
        /// at a 0.25m radius, so its upper "centre" IS its centre, only 0.25m above
        /// the feet — while the probe was built at the STANDING radius of 0.30m and
        /// therefore hung 0.05m BELOW THE FLOOR. It hit the terrain on every tick,
        /// Fits returned false, and prone became a stance with no way out: not just
        /// no standing up, but no crouching either, since that probe is built the
        /// same way. Measuring from the surfaces makes the arithmetic exact at every
        /// stance, degenerate or not.
        ///
        /// The radius shrinks when the slab is thinner than the probe. That keeps
        /// the volume EXACTLY the new region rather than something that spills below
        /// it, which matters for the per-tick re-check during a transition: those
        /// increments are about 2cm, and a full-radius probe there would extend a
        /// third of a metre past the target and refuse to complete a stand-up that
        /// was already granted. The cost is that a 2cm step is checked with a 1cm
        /// probe — narrow, but the full-width check has already been made against
        /// the whole target before any growth was allowed.
        /// </summary>
        public static bool GrowthRegion(Vector3 position,
                                        in MovementVolume current,
                                        in MovementVolume target,
                                        out Vector3 lower,
                                        out Vector3 upper,
                                        out float radius)
        {
            lower = position;
            upper = position;
            radius = 0f;

            float bottom = current.TopY(position.y);
            float top = target.TopY(position.y);

            /* Shrinking, or growing without getting taller. Answered before any
             * geometry, and it is what guarantees a player can always escape
             * downward and can never be locked into a stance by the world. */
            if (top <= bottom)
                return false;

            radius = Mathf.Min(target.Radius, (top - bottom) * 0.5f);

            lower = new Vector3(position.x, bottom + radius, position.z);
            upper = new Vector3(position.x, top - radius, position.z);
            return true;
        }
    }

    /// <summary>
    /// The world, as far as movement is concerned: sweep the player's capsule,
    /// push it out of anything it is already inside, and answer whether there is
    /// room to grow.
    ///
    /// This interface exists so that <see cref="PlayerMovement.Move"/> can have
    /// collision without reaching for it. CLAUDE.md bars physics queries from
    /// movement code because scene state is a hidden input, and a hidden input
    /// is what makes a replayed tick disagree with the original. Passing the
    /// world in as an argument keeps Move a function of its arguments — the same
    /// move that was made for the tuning — so the rule is satisfied by
    /// construction rather than by exception.
    ///
    /// It also buys the thing that was otherwise lost: a Move that queries
    /// Physics directly can only be tested by building a scene. Against this
    /// interface a test supplies whatever world it wants, including the flat
    /// plane the previous implementation hard-coded.
    ///
    /// ---------------------------------------------------------------------
    /// Why querying at tick time is now deterministic, when it would not have
    /// been before
    ///
    /// A query answers about the world as of the last physics step. Under
    /// Unity's default scheduling those steps happen on FixedUpdate, on a clock
    /// that is not the network tick, so the same replayed tick could sample the
    /// world at a different point in its evolution and get a different answer —
    /// exactly the hidden input the rule is about.
    ///
    /// Flipping m_AutoSimulation and putting Fish-Net into
    /// PhysicsMode.TimeManager moves the step onto the tick, so a tick and the
    /// world state it sees advance together and a replay of tick N always
    /// queries the world as of tick N. That is why the two changes had to land
    /// together, and why the deferral in CLAUDE.md pointed at this moment.
    ///
    /// What still has to hold, and is not enforced anywhere:
    ///
    ///   The collision geometry must be identical on every peer. Static scene
    ///   geometry is, because it is loaded from the same asset rather than
    ///   replicated. A collider created at runtime on one side only — a debug
    ///   volume, an editor-only prop, anything spawned outside Fish-Net — is a
    ///   desync that will present as rubber-banding near that object and
    ///   nowhere else.
    ///
    ///   Implementations must exclude networked objects. Their positions are
    ///   predicted and differ between peers by design, so colliding with them
    ///   would feed a per-peer value into the simulation. Player-versus-player
    ///   collision therefore needs its own answer and does not come free here.
    /// </summary>
    public interface IMovementCollider
    {
        /// <summary>
        /// Sweeps <paramref name="volume"/> from <paramref name="position"/>
        /// along <paramref name="direction"/>, up to <paramref name="distance"/>.
        /// Returns false when nothing is in the way.
        /// </summary>
        bool Sweep(Vector3 position, Vector3 direction, float distance,
                   in MovementVolume volume, out MovementHit hit);

        /// <summary>
        /// Returns a position clear of anything <paramref name="volume"/> is
        /// currently intersecting, or <paramref name="position"/> unchanged when
        /// it is already clear.
        ///
        /// Needed because sweeps are meaningless from inside geometry: a cast
        /// that starts overlapping reports either nothing or a zero-distance hit
        /// with an arbitrary normal, so a capsule that gets inside the terrain
        /// stays there and slides around under it. Spawning is the common way
        /// in — the spawn point is authored, the terrain is imported, and
        /// nothing guarantees the first is above the second.
        /// </summary>
        Vector3 ResolveOverlap(Vector3 position, in MovementVolume volume);

        /// <summary>
        /// Whether <paramref name="target"/> would fit at
        /// <paramref name="position"/>, given the player currently occupies
        /// <paramref name="current"/>.
        ///
        /// This is what stops a crouched player standing up inside a floor, a
        /// vent or the underside of a staircase. Without it, growing the capsule
        /// leaves it interpenetrating and ResolveOverlap then ejects the player
        /// through whatever was above them — which reads as being launched by
        /// geometry rather than as a missing check.
        ///
        /// Asked as "does the target fit", not "is there room above", because the
        /// two differ where the obstruction is beside the player rather than over
        /// them: prone occupies a longer footprint than standing does, so
        /// standing up in a narrow gap can be blocked by a wall the prone body
        /// was lying between.
        /// </summary>
        bool Fits(Vector3 position, in MovementVolume current, in MovementVolume target);
    }
}
