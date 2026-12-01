-- The trigger that copies a model's availability onto its versions fires whenever an UPDATE names
-- "availability", even with the same value. A model save that resubmits its availability therefore
-- reset every version to the model's value, including a version set Private or Unsearchable on its
-- own. The cascade now runs only when the model's availability actually changes.
--
-- Function only: trigger_update_version_availability (BEFORE UPDATE OF availability ON "Model")
-- is unchanged.
--
-- HAND-APPLIED, any time: the app does not depend on it. Undo: re-run the previous body, the same
-- function without the first IF.

CREATE OR REPLACE FUNCTION update_version_availability()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.availability IS NOT DISTINCT FROM OLD.availability THEN
        RETURN NEW;
    END IF;
    IF NEW.availability = 'Private'::"Availability" THEN
        UPDATE "ModelVersion" SET availability = 'Private'::"Availability" WHERE "modelId" = NEW.id;
    ELSIF NEW.availability = 'Public'::"Availability" THEN
        UPDATE "ModelVersion" SET availability = 'Public'::"Availability" WHERE "modelId" = NEW.id AND availability != 'EarlyAccess'::"Availability";
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
