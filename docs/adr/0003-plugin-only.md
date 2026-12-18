# Run intake inside Enconvo

As in Teams Bot, v1 uses an Enconvo plugin rather than a separately supervised receiver. This simplifies operation but means that when Enconvo stops, intake and attachment capture stop too; provider redelivery is not guaranteed. The recovery promise covers durably accepted messages, not all messages sent during downtime.

## Consequences

Test a stalled agent worker with a live receiver separately from a full host outage. Restore the listener on host startup, reconcile pending work before replay and request a resend for unavailable attachments. If listener recovery cannot be verified, block release rather than silently adding a companion service.
