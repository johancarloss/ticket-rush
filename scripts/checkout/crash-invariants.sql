WITH event_orders AS (
  SELECT o.*, CASE
    WHEN status = 'RESERVED' AND hold_until <= now() THEN 'CANCELLED'
    ELSE status
  END AS effective_status
  FROM checkout.orders AS o
  WHERE event_id = :'test_event'
), order_charges AS (
  SELECT o.order_id, count(c.id) AS charges,
    count(c.id) FILTER (WHERE c.status = 'approved') AS approved
  FROM event_orders AS o
  LEFT JOIN payment.charges AS c ON c.order_id = o.order_id::text
  GROUP BY o.order_id
), confirmed_seats AS (
  SELECT os.seat_id, o.user_id
  FROM event_orders AS o
  JOIN checkout.order_seats AS os USING (order_id)
  WHERE o.status = 'CONFIRMED'
), states AS (
  SELECT effective_status, count(*) AS n FROM event_orders GROUP BY effective_status
)
SELECT json_build_object(
  'states', COALESCE((SELECT json_object_agg(effective_status, n) FROM states), '{}'),
  'sentinelState', (SELECT status FROM event_orders WHERE order_id::text = :'sentinel'),
  'sentinelChargeCount', (
    SELECT charges FROM order_charges WHERE order_id::text = :'sentinel'
  ),
  'sentinelApprovedCount', (
    SELECT approved FROM order_charges WHERE order_id::text = :'sentinel'
  ),
  'duplicateCharges', (SELECT count(*) FROM order_charges WHERE charges > 1),
  'confirmedWithoutApproval', (
    SELECT count(*) FROM event_orders AS o JOIN order_charges AS c USING (order_id)
    WHERE o.status = 'CONFIRMED' AND c.approved <> 1
  ),
  'cancelledWithApproval', (
    SELECT count(*) FROM event_orders AS o JOIN order_charges AS c USING (order_id)
    WHERE o.effective_status = 'CANCELLED' AND c.approved > 0
  ),
  'duplicateSeats', (
    SELECT count(*) FROM (SELECT seat_id FROM confirmed_seats GROUP BY seat_id HAVING count(*) > 1) AS duplicates
  ),
  'seatMismatches', (
    SELECT count(*) FROM confirmed_seats AS cs
    LEFT JOIN inventory.seats AS s ON s.event_id = :'test_event' AND s.seat_id = cs.seat_id
    WHERE s.status IS DISTINCT FROM 'sold' OR s.sold_to IS DISTINCT FROM cs.user_id
  )
);
