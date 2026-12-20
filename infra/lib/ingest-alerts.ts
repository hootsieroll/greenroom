import { Duration, Validations } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  Metric,
  TreatMissingData,
  type IAlarmAction,
} from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import type { Queue } from "aws-cdk-lib/aws-sqs";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";

/** Where the daily job on the Mac mini reports a successful pass (agents/ingest daily.py). */
export const INGEST_METRIC_NAMESPACE = "Greenroom/Ingest";
export const PASS_SUCCEEDED_METRIC = "PassSucceeded";
/** How long without a successful pass before the email goes out. */
export const NO_SUCCESS_ALARM_HOURS = 30;

export interface IngestAlertsProps {
  /** The address the alarms email. Never committed: the repo is public. */
  readonly email: string;
  readonly deadLetterQueue: Queue;
}

/**
 * Emails when ingestion stops working (docs/running-on-the-mini.md, "Finding out about a
 * failure"). Two standard alarms and one SNS topic, all inside the free tier.
 *
 * - **No successful pass for 30 hours.** The job sends `PassSucceeded` after each good pass,
 *   and silence counts as failure, so one alarm covers a failed pass, a crashed job, a mini
 *   that is off and a lost internet connection.
 * - **Anything in the candidates dead-letter queue.** A candidate the worker failed on three
 *   times; it waits there for 14 days.
 */
export class IngestAlerts extends Construct {
  readonly topic: Topic;
  readonly noSuccessAlarm: Alarm;
  readonly deadLetterAlarm: Alarm;

  constructor(scope: Construct, id: string, props: IngestAlertsProps) {
    super(scope, id);
    if (!props.email.trim()) {
      throw new Error("IngestAlerts: email must be a non-empty email address.");
    }

    this.topic = new Topic(this, "Topic", {
      displayName: "Greenroom ingest alerts",
      enforceSSL: true,
    });
    // AWS sends a confirmation email first; nothing arrives until it is confirmed.
    this.topic.addSubscription(new EmailSubscription(props.email));
    const notify: IAlarmAction = new SnsAction(this.topic);

    this.noSuccessAlarm = new Alarm(this, "NoSuccessfulPass", {
      alarmName: "greenroom-ingest-no-successful-pass",
      alarmDescription:
        `No successful ingest pass from the Mac mini for ${NO_SUCCESS_ALARM_HOURS} hours. ` +
        "Look at ~/Library/Logs/greenroom/ on the mini (state.json says the last problem).",
      // One-hour sums over the last 30 hours: alarms once all 30 are empty. An alarm may look
      // back up to 7 days when its period is an hour or more.
      metric: new Metric({
        namespace: INGEST_METRIC_NAMESPACE,
        metricName: PASS_SUCCEEDED_METRIC,
        statistic: "Sum",
        period: Duration.hours(1),
      }),
      evaluationPeriods: NO_SUCCESS_ALARM_HOURS,
      datapointsToAlarm: NO_SUCCESS_ALARM_HOURS,
      threshold: 1,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      // No data is exactly the failure this alarm is for.
      treatMissingData: TreatMissingData.BREACHING,
    });

    this.deadLetterAlarm = new Alarm(this, "DeadLetters", {
      alarmName: "greenroom-ingest-dead-letters",
      alarmDescription:
        "A candidate is in the ingest dead-letter queue: the worker failed on it 3 times. " +
        "Read it in the SQS console and the worker's logs; it is kept for 14 days.",
      metric: props.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        statistic: "Maximum",
        period: Duration.minutes(5),
      }),
      evaluationPeriods: 1,
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      // SQS sends no data for a queue that has been idle a while; that means empty.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    // An email on the way back to OK as well, so a fixed problem doesn't need checking.
    for (const alarm of [this.noSuccessAlarm, this.deadLetterAlarm]) {
      alarm.addAlarmAction(notify);
      alarm.addOkAction(notify);
    }

    Validations.of(this.topic).acknowledge({
      id: "AwsSolutions-SNS2",
      reason:
        "Alarm emails carry no private data. CloudWatch can't publish to a topic encrypted with the AWS managed key, and a customer managed key would cost $1/month.",
    });
  }
}
