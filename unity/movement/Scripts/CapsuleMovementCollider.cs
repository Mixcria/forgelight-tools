using FishNet.Object;
using UnityEngine;

namespace Noth1z1.Movement
{
    /// <summary>
    /// <see cref="IMovementCollider"/> backed by Unity's physics queries,
    /// sweeping the player's capsule at whatever size the caller asks for.
    ///
    /// Allocation-free on purpose. This runs once or more per tick per player,
    /// and again for every replayed tick during a reconcile — a 300ms round trip
    /// at 60Hz replays about eighteen ticks in one frame, so a per-query
    /// allocation here becomes a per-frame garbage spike that only appears under
    /// latency. The NonAlloc query forms and the reused buffers are what keep
    /// that flat.
    ///
    /// ---------------------------------------------------------------------
    /// THE BUFFERS GROW, AND THAT IS A DETERMINISM FIX RATHER THAN A BUG FIX.
    ///
    /// This class used to hold sixteen entries on the reasoning that "a capsule
    /// sweep of a couple of metres through terrain and props touches a handful of
    /// colliders". That was suspected of causing the fall-through and it does not:
    /// ZoneWorldAudit's collider census stood a player capsule at 3,600 positions
    /// across the city tile and the worst case was NINE overlaps and eight
    /// ground-probe hits. Sixteen was never reached. The real cause is the
    /// zero-distance handling in <see cref="Sweep"/>, documented there.
    ///
    /// The growth is kept anyway, for the reason the old comment could only warn
    /// about. <c>Physics.CapsuleCastNonAlloc</c> does not return the NEAREST hits:
    /// it fills the buffer in an order it does not define and stops, so a full
    /// buffer discards an arbitrary subset — and two peers running the same tick
    /// can discard *different* colliders and diverge under prediction. A query
    /// that did not fill its buffer returned everything, so re-running at double
    /// the size until it comes back unfilled makes every peer see the same set by
    /// construction. Correctness stops depending on a constant being big enough,
    /// which matters more for a number measured at nine today than it would for
    /// one measured at nine forever.
    ///
    /// Still allocation-free where it matters. The arrays are fields, growth is
    /// amortised and in practice never happens, and the steady state is the same
    /// two reused arrays the old code had.
    ///
    /// ---------------------------------------------------------------------
    /// THE SHAPE IS AN ARGUMENT, NOT STATE ON THIS CLASS
    ///
    /// Every query takes a <see cref="MovementVolume"/>, and the capsule's radius
    /// and height come from it rather than from the CapsuleCollider component.
    ///
    /// Stance changes the shape — 1.80m standing against 0.50m prone — so a
    /// collider that read its dimensions off the component would answer with
    /// whatever stance was set last. During a reconcile replay that is the
    /// CURRENT stance, not the stance of the tick being replayed, so a player who
    /// crouched would have their earlier standing ticks re-simulated with a
    /// crouched capsule. That is a hidden input in exactly the sense
    /// <see cref="IMovementCollider"/> warns about, and it would present as
    /// rubber-banding only when a stance change happened under latency — which is
    /// to say, almost never in the Editor.
    ///
    /// The component is still written, but in one place only:
    /// <see cref="ResolveOverlap"/>, which is the only method that hands the
    /// Collider OBJECT to a physics call rather than describing a shape to one.
    /// It is written from that method's own argument, so it carries nothing
    /// between calls and a replay of tick N still queries the capsule of tick N.
    /// </summary>
    public sealed class CapsuleMovementCollider : IMovementCollider
    {
        /// <summary>
        /// Starting size. Chosen to cover an ordinary street without growing at
        /// all, not as a limit — the growth below is what makes it correct.
        /// </summary>
        private const int InitialBufferSize = 32;

        /// <summary>
        /// Where growth stops and the result is reported as untrustworthy.
        ///
        /// A ceiling has to exist or a pathological position — inside the
        /// collision of a whole building kit — would double until it ran out of
        /// memory. 1024 colliders inside one capsule is far past anything the
        /// map legitimately contains, so reaching it means something else is
        /// wrong and the honest response is to say so rather than to keep
        /// allocating.
        /// </summary>
        private const int MaxBufferSize = 1024;

        /// <summary>
        /// How far behind the sweep's start the cast actually begins, in metres.
        ///
        /// Large enough to clear the skin gap the movement code parks the capsule
        /// at — and therefore to turn "standing on the floor" from a zero-distance
        /// report into an ordinary hit — and small enough that nothing the player
        /// has already walked past can re-enter the query. 8 cm is comfortably
        /// above MovementTuning's default skin width and comfortably below a stair
        /// riser.
        ///
        /// It is not a tuning knob for feel: every distance this class reports is
        /// corrected back by exactly this amount, so changing it moves nothing the
        /// caller can see. It only decides how deep a pre-existing overlap has to
        /// be before the contact becomes unrecoverable.
        /// </summary>
        private const float BackOff = 0.08f;

        private readonly CapsuleCollider _capsule;
        private readonly Transform _self;
        private readonly LayerMask _mask;

        private RaycastHit[] _hits = new RaycastHit[InitialBufferSize];
        private Collider[] _overlaps = new Collider[InitialBufferSize];

        /// <summary>
        /// True once a query filled even the maximum buffer, meaning results were
        /// genuinely discarded. Sticky: it reports that it happened at all, which
        /// is the actionable fact.
        ///
        /// With the growth below this should never fire. It is kept precisely
        /// because it should never fire — if it does, the assumption that a
        /// bounded number of colliders can occupy one capsule has broken, and
        /// that is worth a line in the console rather than a silent wrong answer.
        /// </summary>
        public bool Overflowed { get; private set; }

        /// <summary>
        /// Runs a capsule sweep, growing the buffer until it comes back unfilled.
        ///
        /// The termination test is <c>count &lt; buffer.Length</c> and not
        /// <c>count &lt;= </c>: a query returning exactly as many hits as the
        /// buffer holds is indistinguishable from one that was truncated at that
        /// point, so it has to be retried at a larger size. The cost of being
        /// wrong in the other direction is the bug this replaces.
        /// </summary>
        private int SweepAll(Vector3 lower, Vector3 upper, float radius,
                             Vector3 heading, float distance)
        {
            while (true)
            {
                int count = Physics.CapsuleCastNonAlloc(
                    lower, upper, radius, heading, _hits, distance,
                    _mask, QueryTriggerInteraction.Ignore);

                if (count < _hits.Length)
                    return count;

                if (_hits.Length >= MaxBufferSize)
                {
                    ReportOverflow(_hits.Length);
                    return count;
                }

                _hits = new RaycastHit[_hits.Length * 2];
            }
        }

        /// <summary>The overlap equivalent of <see cref="SweepAll"/>.</summary>
        private int OverlapAll(Vector3 lower, Vector3 upper, float radius)
        {
            while (true)
            {
                int count = Physics.OverlapCapsuleNonAlloc(
                    lower, upper, radius, _overlaps,
                    _mask, QueryTriggerInteraction.Ignore);

                if (count < _overlaps.Length)
                    return count;

                if (_overlaps.Length >= MaxBufferSize)
                {
                    ReportOverflow(_overlaps.Length);
                    return count;
                }

                _overlaps = new Collider[_overlaps.Length * 2];
            }
        }

        /// <summary>
        /// Records a query that filled even the maximum buffer, and says so once.
        ///
        /// Once per collider, gated on the sticky flag, and that gating is
        /// necessary rather than tidy: this runs inside the predicted tick, and a
        /// reconcile after a 300ms round trip replays about eighteen ticks in one
        /// frame. An ungated warning would emit eighteen copies per frame for as
        /// long as the player stood in the wrong place.
        /// </summary>
        private void ReportOverflow(int size)
        {
            if (Overflowed)
                return;

            Overflowed = true;

            Debug.LogWarning(
                $"[CapsuleMovementCollider] A movement query filled a {size}-entry buffer — the growth " +
                "ceiling — so some colliders were dropped and a collision may have been missed. " +
                "Dropped results are unordered, so peers can disagree here and diverge under " +
                "prediction. That many colliders inside one capsule means something is wrong with the " +
                "geometry rather than with the buffer. Reported once per player.");
        }

        public CapsuleMovementCollider(CapsuleCollider capsule, LayerMask mask)
        {
            _capsule = capsule;
            _self = capsule.transform.root;
            _mask = mask;
        }

        /// <summary>
        /// The two sphere centres of the capsule described by
        /// <paramref name="volume"/>, for a capsule whose origin is at
        /// <paramref name="position"/>.
        ///
        /// Read from the volume rather than off the component, so the shape is the
        /// caller's and not whatever was last written — see the note on the class.
        /// The volume's own offset is applied here, which is what makes the
        /// shorter stances stand on the same feet as the standing capsule; see
        /// <see cref="MovementVolume"/>.
        ///
        /// A capsule shorter than twice its radius degenerates to a sphere, which
        /// is what the Max guards, and the prone volume is deliberately in that
        /// region.
        ///
        /// Assumes the capsule is Y-axis aligned and unrotated relative to the
        /// player root. A pitched capsule would need the transform's rotation
        /// folded in here, and the player deliberately never pitches — see
        /// PlayerController.ApplyStateToTransform.
        /// </summary>
        private static void Endpoints(Vector3 position, in MovementVolume volume,
                                      out Vector3 lower, out Vector3 upper)
        {
            float halfSpine = Mathf.Max(0f, volume.Height * 0.5f - volume.Radius);
            Vector3 centre = position + new Vector3(0f, volume.CentreOffsetY, 0f);

            lower = centre + Vector3.down * halfSpine;
            upper = centre + Vector3.up * halfSpine;
        }

        public bool Sweep(Vector3 position, Vector3 direction, float distance,
                          in MovementVolume volume, out MovementHit hit)
        {
            hit = default;

            if (distance <= 0f || direction.sqrMagnitude < 1e-12f)
                return false;

            Vector3 heading = direction.normalized;

            Endpoints(position, volume, out Vector3 lower, out Vector3 upper);

            /* THE SWEEP STARTS BEHIND THE CAPSULE, AND THIS IS WHAT STOPS PLAYERS
             * SINKING THROUGH THE FLOOR.
             *
             * A sweep that begins already touching a surface reports distance 0
             * with no usable normal — PhysX has no separating axis to give. The
             * previous code handled that by asking Physics.ComputePenetration for
             * the contact direction, and DROPPING the hit when that failed, on the
             * documented assumption that "ResolveOverlap digs it out on the next
             * tick".
             *
             * ComputePenetration does not work on any collider in this world.
             * Measured by ZoneWorldAudit's collider census over 3,600 standing
             * positions in the city: 0 of 702 attempts succeeded against concave
             * MeshColliders and 0 of 287 against the TerrainCollider, which is
             * every surface the player can stand on. PhysX supports penetration
             * queries between convex shapes only, and Unity's manual says as much.
             *
             * So both halves of that arrangement were inert. ResolveOverlap
             * returned its input unchanged every single tick, and every flush
             * contact was silently discarded from the sweep. The consequence is
             * not a missed collision, it is a compounding one: a capsule resting
             * on a floor loses the floor, gravity moves it a tick's worth into it,
             * the next tick's contact is flush again and is dropped again. The
             * player descends smoothly through the street — which reads as bad
             * collision on that building rather than as a physics API returning
             * false, and is exactly the sinking in the recording.
             *
             * Backing the sweep origin up along the heading fixes it with the one
             * query that does work. The surface that was flush is now a normal hit
             * at a real distance with a real normal, and the offset is subtracted
             * again so every distance this method returns is still measured from
             * the caller's own position. No unsupported API, nothing to recover
             * afterwards, and deterministic — which matters, because the old path
             * gave a different answer depending on whether a shape happened to be
             * convex, and that is the kind of difference that diverges peers.
             *
             * A surface genuinely BEHIND the capsule cannot be picked up by this:
             * its normal faces back toward the sweep, so the into-surface test
             * below rejects it, as it always did. */
            Vector3 origin = -heading * BackOff;
            lower += origin;
            upper += origin;

            int count = SweepAll(lower, upper, volume.Radius, heading, distance + BackOff);

            bool found = false;
            float best = float.MaxValue;

            for (int i = 0; i < count; i++)
            {
                ref RaycastHit candidate = ref _hits[i];

                if (!Accepts(candidate.collider))
                    continue;

                /* A hit at exactly zero even after the back-off means the capsule
                 * was already inside this collider by more than BackOff — deeply
                 * embedded rather than merely touching. There is no normal to
                 * recover from a sweep in that state, so the candidate is skipped
                 * and the rest of the buffer answers.
                 *
                 * It should now be rare rather than universal: the case that used
                 * to take this branch on every tick was a capsule standing ON a
                 * floor, and that is exactly what the back-off turns into an
                 * ordinary hit. */
                if (candidate.distance <= 0f)
                    continue;

                /* Back into the caller's frame. Clamped rather than allowed
                 * negative: a surface between the backed-off origin and the
                 * caller's position is one the capsule is flush against, and the
                 * honest distance to it is zero — a negative would let
                 * SweepAndSlide's `hit.Distance - SkinWidth` push the player
                 * backwards through it. */
                float hitDistance = Mathf.Max(0f, candidate.distance - BackOff);
                Vector3 hitNormal = candidate.normal;

                /* A contact the capsule is leaving is not an obstacle.
                 *
                 * The normal points out of the surface, so heading into it gives
                 * a negative dot, and zero or positive means the motion is
                 * tangential to the surface or away from it. Without this test a
                 * single grazing contact blocks every sweep taken from that
                 * position in *every* direction — including the upward probe
                 * TryStepUp opens with, which is why stepping quietly stopped
                 * working while the capsule was touching anything at all. */
                if (Vector3.Dot(heading, hitNormal) >= 0f)
                    continue;

                /* A total order, not just "nearest wins".
                 *
                 * CapsuleCastNonAlloc does not define the order it fills the
                 * buffer in, so a plain `<` keeps whichever of two equally distant
                 * hits happened to be written first — and "whichever happened to
                 * be first" is precisely the kind of value that can differ between
                 * the server and a client running the same tick. Rare, but the
                 * geometry that produces exact ties is not exotic: a prop resting
                 * flush on terrain gives two surfaces at the same range, and the
                 * step-up probe aims a sweep straight at that arrangement.
                 *
                 * Ties break toward the more upward-facing normal, which is both
                 * deterministic and the useful answer — given a choice between a
                 * floor and a wall at identical distance, the floor is what the
                 * player should be standing on. */
                bool better = hitDistance < best ||
                              (hitDistance == best && hitNormal.y > hit.Normal.y);

                if (better)
                {
                    best = hitDistance;
                    hit = new MovementHit { Normal = hitNormal, Distance = hitDistance };
                    found = true;
                }
            }

            return found;
        }

        /// <summary>
        /// Pushes the capsule out of anything it is already inside.
        ///
        /// MEASURED TO DO NOTHING AGAINST THE STATIC WORLD, and that is recorded
        /// here rather than fixed because there is nothing here to fix. PhysX
        /// supports penetration queries between CONVEX shapes only; Unity's manual
        /// says a non-convex MeshCollider is not supported, and the terrain is not
        /// either. ZoneWorldAudit's census put the numbers on it: 0 of 702
        /// attempts succeeded against concave MeshColliders and 0 of 287 against
        /// the TerrainCollider, which between them are every surface in this map.
        /// So this method returns its input unchanged, every tick, everywhere.
        ///
        /// It is kept for two reasons. It is correct for the colliders it CAN
        /// answer for — vehicles, doors and anything else convex that arrives
        /// later — and it costs one overlap query per tick, which is cheap next to
        /// the sweeps. What it must not be is relied upon: <see cref="Sweep"/>
        /// used to discard flush contacts on the stated assumption that this would
        /// recover them next tick, and that assumption is what let players sink
        /// through the street. The back-off in Sweep is what actually keeps the
        /// capsule out of geometry now, by never letting it get in.
        /// </summary>
        public Vector3 ResolveOverlap(Vector3 position, in MovementVolume volume)
        {
            /* The one place the component's own dimensions matter, because
             * ComputePenetration takes a Collider rather than a shape — there is
             * no way to ask it about a capsule that does not exist as a component.
             * Written from this call's argument, so it carries nothing between
             * calls and a replayed tick still asks about its own stance. */
            ApplyVolume(volume);

            Endpoints(position, volume, out Vector3 lower, out Vector3 upper);

            int count = OverlapAll(lower, upper, volume.Radius);

            Vector3 resolved = position;

            for (int i = 0; i < count; i++)
            {
                Collider other = _overlaps[i];
                if (!Accepts(other))
                    continue;

                /* ComputePenetration is given the capsule's pose explicitly
                 * rather than its transform's, because the position being
                 * resolved is a simulated one that the transform has not been
                 * moved to yet — during a reconcile replay it never will be.
                 * Passing the transform would resolve against last frame's pose
                 * and return a correction for the wrong place.
                 *
                 * `resolved` and not the capsule's centre: ApplyVolume has put the
                 * stance offset on the component's own `center`, and Unity adds
                 * that itself, so passing the centre would apply it twice. That
                 * was harmless while every stance had a zero offset and is not
                 * now. */
                if (Physics.ComputePenetration(
                        _capsule, resolved, Quaternion.identity,
                        other, other.transform.position, other.transform.rotation,
                        out Vector3 direction, out float depth))
                {
                    resolved += direction * depth;
                }
            }

            return resolved;
        }

        public bool Fits(Vector3 position, in MovementVolume current, in MovementVolume target)
        {
            /* The region that has to be clear is geometry, and it lives with the
             * geometry — see MovementVolume.GrowthRegion, which also carries why
             * this must not be worked out here. The short version: the self-check's
             * stub world answered this question its own way, the two disagreed, and
             * the suite passed a build in which prone was a stance with no way out.
             *
             * What is left here is the part that is genuinely this class's job:
             * asking Unity whether anything is in that region.
             *
             * An overlap rather than a sweep, so unlike Sweep it needs no back-off —
             * OverlapCapsule reports what it intersects and has no separating axis to
             * fail to produce. The ComputePenetration finding above does not touch it
             * either: no penetration depth is asked for, only whether anything is
             * there. */
            if (!MovementVolume.GrowthRegion(position, current, target,
                                             out Vector3 lower, out Vector3 upper, out float radius))
            {
                return true;
            }

            int count = OverlapAll(lower, upper, radius);

            for (int i = 0; i < count; i++)
            {
                if (Accepts(_overlaps[i]))
                    return false;
            }

            return true;
        }

        /// <summary>
        /// Points the component at a given volume, for the one call that needs a
        /// real Collider. Guarded on the value having changed, so the common case
        /// costs nothing.
        /// </summary>
        private void ApplyVolume(in MovementVolume volume)
        {
            if (_capsule.height != volume.Height)
                _capsule.height = volume.Height;

            if (_capsule.radius != volume.Radius)
                _capsule.radius = volume.Radius;

            Vector3 centre = new Vector3(0f, volume.CentreOffsetY, 0f);
            if (_capsule.center != centre)
                _capsule.center = centre;

            /* The capsule must stay Y-aligned: Endpoints and the
             * ComputePenetration call both assume an upright capsule, and the
             * player deliberately never pitches. */
            if (_capsule.direction != 1)
                _capsule.direction = 1;
        }

        /// <summary>
        /// Whether a collider may take part in movement collision.
        ///
        /// Two exclusions, both load-bearing rather than tidiness. The player's
        /// own capsule is always overlapping the position being swept from, so
        /// including it would stop every move immediately. And anything carrying
        /// a NetworkObject is excluded because its position is predicted: it sits
        /// at a different place on the owner, the server and an observer at the
        /// same tick, so colliding with it would feed a per-peer value into a
        /// simulation that has to agree across peers. That rules out
        /// player-versus-player collision, which needs a design of its own —
        /// see the note on <see cref="IMovementCollider"/>.
        /// </summary>
        private bool Accepts(Collider other)
        {
            if (other == null || other.transform.root == _self)
                return false;

            return other.GetComponentInParent<NetworkObject>() == null;
        }
    }
}
