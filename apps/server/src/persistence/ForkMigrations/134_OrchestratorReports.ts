import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestrator_reports (
      handoff_id TEXT PRIMARY KEY,
      recipient_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      after_ordinal INTEGER NOT NULL,
      incomplete INTEGER NOT NULL DEFAULT 0,
      read_item_id TEXT,
      receipt_token TEXT,
      read_version TEXT,
      read_revision TEXT,
      read_through INTEGER NOT NULL DEFAULT 0,
      read_complete INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE orchestrator_report_workers (
      worker_id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      handoff_id TEXT NOT NULL,
      notice_id TEXT,
      worker_run_id TEXT,
      withdrawn INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX orchestrator_report_workers_request ON orchestrator_report_workers(handoff_id)`;
  yield* sql`
    CREATE TRIGGER orchestrator_report_changed AFTER UPDATE OF payload_json
    ON orchestration_v2_projection_turn_items
    WHEN OLD.type='assistant_message' AND OLD.status='completed'
      AND EXISTS (SELECT 1 FROM orchestrator_reports WHERE run_id=OLD.run_id AND read_item_id=OLD.turn_item_id)
      AND CASE WHEN json_valid(OLD.payload_json) AND json_valid(NEW.payload_json)
        THEN json_extract(OLD.payload_json,'$.text') IS NOT json_extract(NEW.payload_json,'$.text')
        ELSE 0 END
    BEGIN
      UPDATE orchestrator_reports SET read_through=0, read_complete=0, receipt_token=NULL, read_version=NULL, read_revision=NULL
      WHERE run_id=OLD.run_id AND read_item_id=OLD.turn_item_id;
    END
  `;
  // Projection replay may replace the item instead of updating it. State 2 preserves the
  // acknowledgment but includes it in discovery until the stored digest can be compared.
  yield* sql`
    CREATE TRIGGER orchestrator_report_reinserted AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN NEW.type='assistant_message'
    BEGIN
      UPDATE orchestrator_reports SET read_complete=2
      WHERE run_id=NEW.run_id AND read_item_id=NEW.turn_item_id AND read_complete=1;
    END
  `;
  yield* sql`CREATE INDEX orchestrator_reports_recipient ON orchestrator_reports(recipient_id)`;
  yield* sql`CREATE INDEX orchestrator_reports_lead ON orchestrator_reports(lead_id)`;
});
