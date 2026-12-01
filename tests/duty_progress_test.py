"""采集、调查、修复阶段快照的证据门槛，以及无最终台账时的看板展示。"""
import copy
import datetime as dt
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from duty_queue_test import (candidate, freeze, issue, add_repair, deliver, suspended, block, receipt,
                             lane_freeze, conclude, comment)


spec = importlib.util.spec_from_file_location('board_stages', Path(__file__).parents[1] / 'scripts/duty-board.py')
board = importlib.util.module_from_spec(spec)
spec.loader.exec_module(board)
progress = board.progress_module
NOW = dt.datetime(2026, 10, 22, 2, tzinfo=dt.timezone.utc)
BASE = 'https://multica.devops.moego.dev/grm/issues/'


def fixture(rows, complete=False):
    scan = issue('scan', dailyScan={'targetDate': '2026-10-21', 'coverageComplete': True,
                                  'collected': {'canny': 2, 'facebook': 1, 'intercom': 4},
                                  'counts': {'nonBug': 4, 'productDecision': 0, 'csFollowed': 1, 'suspected': 2}})
    scan.update(identifier='GRM-1', assignee_id='agent', title='每日扫描', status='in_progress')
    freeze(scan, rows, complete)
    for index, row in enumerate(rows, 2):
        row.update(identifier=f'GRM-{index}', title='反馈调查｜问题摘要')
    return scan, [scan, *rows]



def v3_comment(marker, body, at='2026-10-22T01:00:00Z', author='agent'):
    author_type = 'agent' if author == 'agent' else 'member'
    return {'author_type': author_type, 'author_id': author, 'created_at': at,
            'content': f'<!-- {marker} v3 -->\n```json\n{json.dumps(body, ensure_ascii=False)}\n```'}


def v3_fixture(candidate_ids=('intercom:1',)):
    scan = issue('scan', dailyScan={'targetDate': '2026-10-21', 'coverageComplete': True,
                                    'collected': {'canny': 1, 'facebook': 1, 'intercom': len(candidate_ids)},
                                    'counts': {'nonBug': 0, 'productDecision': 0, 'csFollowed': 0,
                                               'suspected': len(candidate_ids)},
                                    'sources': {}},
                 dailyExecution={'protocolVersion': 3})
    scan.update(identifier='GRM-V3', assignee_id='agent', workspace_id='workspace',
                title='每日扫描', status='backlog')
    entries = [{'candidateId': candidate_id, 'feedbackDate': '2026-10-21', 'source': 'intercom',
                'sourceUrl': f'https://app.intercom.com/conversation/{candidate_id.split(":")[-1]}',
                'summary': candidate_id} for candidate_id in candidate_ids]
    scan['_comments'] = [v3_comment(progress.V3_MANIFEST_MARKER, {
        'protocolVersion': 3, 'roundId': 'scan', 'feedbackDate': '2026-10-21',
        'candidateCount': len(entries), 'candidateSetSha256': progress.queue.candidate_set_hash(list(candidate_ids)),
        'attachmentId': 'manifest', 'sha256': 'manifest-sha', 'readbackHashVerified': True,
        'candidates': entries})]
    lanes = [{**issue(f'lane-{number}', dailyLane={
        'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'investigate_lane', 'roundId': 'scan', 'lane': number}),
               'parent_issue_id': 'scan', 'identifier': f'GRM-L{number}',
               'title': f'调查工位 {number}', '_comments': []} for number in (1, 2)]
    bugs = []
    for candidate_id in candidate_ids:
        bugs.append({**issue('bug-' + candidate_id.split(':')[-1], dailyBug={
            'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'bug', 'batchId': 'scan',
            'sourceScanId': 'scan', 'candidateId': candidate_id,
            'investigationRef': f'scan:{candidate_id}', 'feedbackDate': '2026-10-21',
            'source': 'intercom', 'sourceUrl': entries[len(bugs)]['sourceUrl']}),
                     'parent_issue_id': 'scan', 'identifier': f'GRM-B{len(bugs) + 1}',
                     'title': '修复｜' + candidate_id, '_comments': []})
    return scan, lanes, bugs, entries


def v3_investigation(entry, conclusion='confirmed', token=1, attachment='report'):
    item = {'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'investigate', 'roundId': 'scan',
            'sourceScanId': 'scan', 'candidateId': entry['candidateId'], 'feedbackDate': entry['feedbackDate'],
            'sourceUrl': entry['sourceUrl'], 'fencingToken': token, 'conclusion': conclusion,
            'evidenceRevision': 'intercom:' + entry['candidateId'].split(':')[-1],
            'report': {'attachmentId': attachment, 'sha256': 'report-sha', 'readbackVerified': True}}
    if conclusion == 'confirmed':
        item['verification'] = {'fixable': True, 'productDecisionRequired': False,
                                'expectedBehaviorRef': 'expected', 'observedDeviationRef': 'observed',
                                'dedupeRef': 'dedupe'}
    elif conclusion in {'duplicate', 'excluded', 'cs_followed'}:
        item['conclusionRef'] = 'conclusion'
    elif conclusion == 'suspended_external':
        item.update(blocker={'kind': 'external_evidence', 'missingEvidence': 'missing',
                             'resumeCondition': 'resume', 'evidenceRevision': 'rev',
                             'attempts': {'source': 's', 'implementation': 'i', 'data': 'd', 'verification': 'v'},
                             'checkedAt': '2026-10-21T00:00:00Z', 'nextCheckAt': '2026-10-22T00:00:00Z'},
                    evidenceRevision='rev')
    return item


def v3_delivery(bug, kind='delivery', at='2026-10-22T03:00:00Z'):
    base = {'protocolVersion': 3, 'issueId': bug['id'], 'roundId': 'scan',
            'candidateId': progress.queue.meta(bug, 'dailyBug')['candidateId']}
    if kind == 'delivery':
        base.update(deliveryVersion=1, prs=['https://github.com/o/r/pull/1'], prHeads=['a' * 40],
                    report={'attachmentId': 'delivery-report', 'sha256': 'delivery-sha', 'readbackVerified': True},
                    slack={'permalink': 'https://slack/delivery', 'readbackVerified': True},
                    ledger={'issue': 'GRM-664', 'commentId': 'ledger-delivery', 'readbackVerified': True})
        marker = 'daily-delivery:v3'
    else:
        base.update(blocker={'kind': 'permission', 'reason': '权限不足', 'resumeCondition': '补权限'},
                    slack={'permalink': 'https://slack/blocked', 'readbackVerified': True},
                    ledger={'issue': 'GRM-664', 'commentId': 'ledger-blocked', 'readbackVerified': True})
        marker = 'daily-blocked:v3'
    return v3_comment(marker, base, at)


def snapshot(scan, issues, runs=None):
    return progress.snapshot(scan, issues, runs if runs is not None else [], NOW, BASE)


class ProgressTests(unittest.TestCase):
    def test_v3_moves_from_registering_to_investigating_repairing_and_completed(self):
        scan, lanes, bugs, entries = v3_fixture(('intercom:1', 'intercom:2'))
        issues = [scan, *lanes, *bugs]
        scan['_comments'] = []
        self.assertEqual(snapshot(scan, issues)['investigation']['state'], 'registering')
        scan['_comments'] = [v3_comment(progress.V3_MANIFEST_MARKER, {
            'protocolVersion': 3, 'roundId': 'scan', 'feedbackDate': '2026-10-21', 'candidateCount': 2,
            'candidateSetSha256': progress.queue.candidate_set_hash(['intercom:1', 'intercom:2']),
            'attachmentId': 'manifest', 'sha256': 'manifest-sha', 'readbackHashVerified': True,
            'candidates': entries})]
        lanes[0]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER,
                                                v3_investigation(entries[0], attachment='r1')))
        self.assertEqual(snapshot(scan, issues)['investigation']['state'], 'investigating')
        lanes[1]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER,
                                                v3_investigation(entries[1], attachment='r2')))
        repairing = snapshot(scan, issues, [{'issue_id': bugs[0]['id'], 'agent_id': 'agent', 'status': 'running'}])
        self.assertEqual((repairing['repair']['state'], repairing['repair']['completed']), ('repairing', 0))
        for bug in bugs:
            bug['status'] = 'done'
            bug['_comments'].append(v3_delivery(bug))
        completed = snapshot(scan, issues)
        self.assertEqual((completed['repair']['state'], completed['repair']['completed']), ('completed', 2))
        self.assertEqual(completed['investigation']['confirmedIssueIds'], ['scan:intercom:1', 'scan:intercom:2'])

    def test_v3_blocked_receipt_is_superseded_by_later_delivery(self):
        scan, lanes, bugs, entries = v3_fixture()
        lanes[0]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0])))
        bug = bugs[0]
        bug['_comments'].append(v3_delivery(bug, 'blocked', '2026-10-22T02:00:00Z'))
        blocked = snapshot(scan, [scan, *lanes, bug])
        self.assertEqual((blocked['repair']['state'], blocked['repair']['blocked']), ('completed_with_blocked', 1))
        bug['_comments'].append(v3_delivery(bug, 'delivery', '2026-10-22T03:00:00Z'))
        delivered = snapshot(scan, [scan, *lanes, bug])
        self.assertEqual((delivered['repair']['state'], delivered['repair']['completed'], delivered['repair']['blocked']),
                         ('completed', 1, 0))

    def test_v3_in_review_without_delivery_needs_attention(self):
        scan, lanes, bugs, entries = v3_fixture()
        lanes[0]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0])))
        bugs[0]['status'] = 'in_review'
        result = snapshot(scan, [scan, *lanes, *bugs])
        self.assertEqual(result['repair']['state'], 'attention')
        self.assertFalse(result['repair']['completed'])
        self.assertIn('缺少有效 deliveryReceipt', '\n'.join(result['warnings']))
        self.assertFalse(bugs[0].get('deliveryReceipt'))

    def test_v3_in_progress_without_active_run_is_recovery_and_not_blocked(self):
        scan, lanes, bugs, entries = v3_fixture()
        lanes[0]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0])))
        bugs[0]['status'] = 'in_progress'
        result = snapshot(scan, [scan, *lanes, *bugs], [])
        self.assertEqual(result['repair']['state'], 'repairing')
        self.assertEqual(result['repair']['blocked'], 0)
        self.assertIn(bugs[0]['id'], result['repair']['needsRecovery'])
        self.assertIn(bugs[0]['id'], result['needsRecovery'])
        self.assertIn('等待 recover', '\n'.join(result['warnings']))

    def test_v3_fencing_token_and_manual_override_precedence(self):
        scan, lanes, bugs, entries = v3_fixture()
        lanes[0]['_comments'] = [
            v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0], 'confirmed', 1, 'r1'),
                       '2026-10-22T02:00:00Z'),
            v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0], 'duplicate', 2, 'r2'),
                       '2026-10-22T03:00:00Z'),
        ]
        result = snapshot(scan, [scan, *lanes, *bugs])
        self.assertEqual(result['investigation']['duplicate'], 1)
        override = v3_investigation(entries[0], 'confirmed', attachment='r3')
        override['manualOverride'] = True
        lanes[1]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, override,
                                                '2026-10-22T04:00:00Z', author='member'))
        result = snapshot(scan, [scan, *lanes, *bugs])
        self.assertEqual(result['investigation']['confirmedIssueIds'], ['scan:intercom:1'])

    def test_v3_progress_text_does_not_render_none_queue_index(self):
        progress_data = {'collection': {'state': 'completed', 'collected': {'canny': 1}, 'total': 1},
                         'investigation': {'state': 'completed', 'completed': 1, 'total': 1, 'confirmed': 1,
                                           'duplicate': 0, 'csFollowed': 0, 'excluded': 0},
                         'repair': {'state': 'repairing', 'completed': 0, 'total': 1, 'index': None},
                         'current': [], 'activityKnown': True, 'nextAction': 'recover'}
        text = str(board.progress_rows(progress_data))
        self.assertIn('串行修复中', text)
        self.assertNotIn('None/1', text)

    def test_v3_done_lanes_are_closed_after_investigation_without_breaking_completion(self):
        scan, lanes, bugs, entries = v3_fixture()
        scan['status'] = 'in_progress'
        for lane in lanes:
            lane['status'] = 'done'
        lanes[0]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0])))
        bugs[0]['status'] = 'done'
        bugs[0]['_comments'].append(v3_delivery(bugs[0]))
        result = snapshot(scan, [scan, *lanes, *bugs])
        self.assertEqual((result['investigation']['state'], result['repair']['state']), ('completed', 'completed'))

    def test_v3_repair_window_before_bug_creation_and_partial_registration(self):
        scan, lanes, bugs, entries = v3_fixture(('intercom:1', 'intercom:2'))
        for index, (lane, entry) in enumerate(zip(lanes, entries), 1):
            lane['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER,
                                                v3_investigation(entry, attachment=f'r{index}')))
        no_bugs = snapshot(scan, [scan, *lanes])
        self.assertEqual(no_bugs['repair'], {'state': 'not_started', 'completed': 0, 'blocked': 0,
                                             'total': 2, 'index': None, 'currentIssueId': None,
                                             'needsRecovery': []})
        partial = snapshot(scan, [scan, *lanes, bugs[0]])
        self.assertEqual((partial['repair']['state'], partial['repair']['total']), ('repairing', 2))
        self.assertIn('已确认 2 个 Bug，已建子卡 1 个', '\\n'.join(partial['warnings']))

    def test_v3_stray_bug_and_duplicate_candidate_are_attention_errors(self):
        scan, lanes, bugs, entries = v3_fixture(('intercom:1', 'intercom:2'))
        for index, (lane, entry) in enumerate(zip(lanes, entries), 1):
            lane['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER,
                                                v3_investigation(entry, attachment=f'r{index}')))
        stray = copy.deepcopy(bugs[0])
        stray['id'] = 'bug-stray'
        stray['metadata']['dailyBug']['candidateId'] = 'intercom:999'
        stray['metadata']['dailyBug']['investigationRef'] = 'scan:intercom:999'
        result = snapshot(scan, [scan, *lanes, bugs[0], stray])
        self.assertEqual(result['repair']['state'], 'attention')
        self.assertIn('修复阶段数据不完整', '\\n'.join(result['warnings']))

        duplicate = copy.deepcopy(bugs[0])
        duplicate['id'] = 'bug-duplicate'
        duplicate['identifier'] = 'GRM-DUP'
        result = snapshot(scan, [scan, *lanes, bugs[0], duplicate])
        self.assertEqual(result['repair']['state'], 'attention')
        self.assertIn('修复阶段数据不完整', '\\n'.join(result['warnings']))

    def test_v3_terminal_bug_without_receipt_needs_attention(self):
        for status in ('done', 'cancelled'):
            scan, lanes, bugs, entries = v3_fixture()
            lanes[0]['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, v3_investigation(entries[0])))
            bugs[0]['status'] = status
            result = snapshot(scan, [scan, *lanes, bugs[0]])
            with self.subTest(status=status):
                self.assertEqual(result['repair']['state'], 'attention')
                self.assertIn(f'处于 {status} 但缺少有效 deliveryReceipt', '\\n'.join(result['warnings']))

    def test_v3_scan_recovery_waits_for_children_and_ignores_unknown_runs(self):
        scan, lanes, bugs, entries = v3_fixture()
        scan['status'] = 'in_progress'
        lanes[0]['status'] = 'in_progress'
        active = snapshot(scan, [scan, *lanes, *bugs],
                          [{'issue_id': lanes[0]['id'], 'agent_id': 'agent', 'status': 'running'},
                           {'issue_id': 'other', 'agent_id': 'agent', 'status': 'running'}])
        self.assertNotIn(scan['id'], active['needsRecovery'])
        idle = snapshot(scan, [scan, *lanes, *bugs], [])
        self.assertIn(scan['id'], idle['needsRecovery'])
        unavailable = progress.snapshot(scan, [scan, *lanes, *bugs], None, NOW, BASE)
        self.assertNotIn(scan['id'], unavailable['needsRecovery'])

    def test_v3_manual_override_loses_to_later_agent_across_timezones_and_bool_token_is_invalid(self):
        scan, lanes, bugs, entries = v3_fixture()
        manual = v3_investigation(entries[0], 'confirmed', attachment='manual')
        manual['manualOverride'] = True
        agent = v3_investigation(entries[0], 'duplicate', token=2, attachment='agent')
        lanes[0]['_comments'] = [v3_comment(progress.V3_INVESTIGATION_MARKER, manual,
                                             '2026-10-22T00:30:00Z', author='member'),
                                 v3_comment(progress.V3_INVESTIGATION_MARKER, agent,
                                             '2026-10-22T09:00:00+08:00')]
        result = snapshot(scan, [scan, *lanes, *bugs])
        self.assertEqual((result['investigation']['confirmed'], result['investigation']['duplicate']), (0, 1))
        lanes[0]['_comments'] = [v3_comment(progress.V3_INVESTIGATION_MARKER,
                                             v3_investigation(entries[0], token=True))]
        result = snapshot(scan, [scan, *lanes, *bugs])
        self.assertEqual(result['investigation']['completed'], 0)

    def test_v3_invalid_readback_fields_are_rejected_without_type_errors(self):
        scan, lanes, bugs, entries = v3_fixture()
        manifest = json.loads(json.dumps(progress._comment_value(scan['_comments'][0], progress.V3_MANIFEST_MARKER)))
        manifest['readbackHashVerified'] = False
        scan['_comments'] = [v3_comment(progress.V3_MANIFEST_MARKER, manifest)]
        with self.assertRaises(progress.queue.QueueError):
            progress.v3_manifest(scan, 'agent')
        for field in ('report', 'slack', 'ledger'):
            bug = copy.deepcopy(bugs[0])
            body = json.loads(v3_delivery(bug)['content'].split('```json\n', 1)[1].rsplit('\n```', 1)[0])
            body[field]['readbackVerified'] = False
            bug['_comments'] = [v3_comment('daily-delivery:v3', body)]
            self.assertIsNone(progress.v3_latest_receipt(bug, scan))
            body[field] = False
            bug['_comments'] = [v3_comment('daily-delivery:v3', body)]
            self.assertIsNone(progress.v3_latest_receipt(bug, scan))

    def test_v3_duplicate_attachment_and_intercom_evidence_are_rejected(self):
        scan, lanes, bugs, entries = v3_fixture(('intercom:1', 'intercom:2'))
        for lane, entry in zip(lanes, entries):
            lane['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER,
                                                v3_investigation(entry, attachment='same-report')))
        with self.assertRaisesRegex(progress.queue.QueueError, '复用了同一份报告附件'):
            progress.investigation_v3(scan, [scan, *lanes])

        scan, lanes, bugs, entries = v3_fixture(('intercom:1', 'intercom:2'))
        for index, (lane, entry) in enumerate(zip(lanes, entries), 1):

            item = v3_investigation(entry, attachment=f'report-{index}')
            item['evidenceRevision'] = 'intercom:1'
            lane['_comments'].append(v3_comment(progress.V3_INVESTIGATION_MARKER, item))
        with self.assertRaisesRegex(progress.queue.QueueError, '复用了同一份 Intercom 会话证据'):
            progress.investigation_v3(scan, [scan, *lanes])

    def test_progress_views_explain_recovery_when_no_run_is_visible(self):
        progress_data = {'collection': {'state': 'completed', 'collected': {'canny': 1}, 'total': 1},
                         'investigation': {'state': 'completed', 'completed': 1, 'total': 1, 'confirmed': 0,
                                           'duplicate': 0, 'csFollowed': 0, 'excluded': 0},
                         'repair': {'state': 'not_needed', 'completed': 0, 'total': 0},
                         'current': [], 'activityKnown': True, 'needsRecovery': ['scan'],
                         'nextAction': 'recover'}
        self.assertIn('有在途任务异常中断待恢复（详见看板警告）', '\\n'.join(board.progress_lines(progress_data)))
        html = board._html_progress({'rows': [{'progress': progress_data}], 'generatedAt': 'now'})
        self.assertIn('有在途任务异常中断待恢复（详见看板警告）', html)


class BoardStagesTests(unittest.TestCase):
    def test_lane_round_progress_counts_comment_records_and_shows_each_lane(self):
        scan, _ = fixture([])
        lanes = lane_freeze(scan, ['a', 'b', 'c'])
        conclude(lanes[0], 'a', 'confirmed')
        lanes[1]['metadata']['dailyLane'].update(state='investigating', currentCandidateId='intercom:b')
        runs = [{'issue_id': 'lane-2', 'agent_id': 'agent', 'status': 'running'}]
        result = snapshot(scan, [scan, *lanes], runs)
        self.assertEqual((result['investigation']['completed'], result['investigation']['total'],
                          result['investigation']['confirmed']), (1, 3, 1))
        self.assertEqual(result['current'][0]['phase'], '调查')
        self.assertEqual(result['current'][0]['summary'], '工位 2/2：摘要b')
        self.assertEqual(result['investigation']['confirmedIssueIds'], ['scan:intercom:a'])

    def test_failure_skip_is_visible_but_never_counted_as_confirmed_or_excluded(self):
        scan, _ = fixture([])
        scan['metadata']['dailyExecution'] = {'investigationFailurePolicy': progress.queue.FAILURE_POLICY}
        lanes = lane_freeze(scan, ['a'])
        item = conclude(lanes[0], 'a', 'investigating')
        item.update(state='skipped_failure', nextAction='恢复来源后续查', failureSkip={
            'retryLimit': 2, 'runIds': ['r1', 'r2', 'r3'], 'reason': '读取失败',
            'resumeCondition': '来源可读', 'skippedAt': '2026-10-23T09:00:00Z'})
        lanes[0]['_comments'][-1] = comment(progress.queue.RECORD_MARKER, item)
        result = snapshot(scan, [scan, *lanes])
        inv = result['investigation']
        self.assertEqual((inv['completed'], inv['skippedFailure'], inv['confirmed'], inv['excluded']), (1, 1, 0, 0))
        self.assertIn('执行失败跳过 1（未确认）', str(board.progress_rows(result)))
        self.assertEqual(result['repair']['state'], 'not_needed')

    def test_partial_investigation_has_collection_and_real_current_work_without_final_ledger(self):
        scan, issues = fixture([candidate('first', 'confirmed'), candidate('second')])
        run = {'issue_id': 'second', 'agent_id': 'agent', 'status': 'running'}
        result = snapshot(scan, issues, [run])
        self.assertEqual(result['collection']['total'], 7)
        self.assertEqual((result['investigation']['completed'], result['investigation']['total'],
                          result['investigation']['confirmed']), (1, 2, 1))
        self.assertEqual(result['repair']['state'], 'not_started')
        self.assertEqual(result['current'][0]['identifier'], 'GRM-3')
        self.assertIn('剩余调查', result['nextAction'])

    def test_saved_report_and_matching_source_revision_are_required_for_completion(self):
        row = candidate('bug', 'confirmed')
        scan, issues = fixture([row])
        for change in ({'evidenceRevision': 'v2'}, {'verification': {'fixable': True}}):
            modified = copy.deepcopy(issues)
            modified[1]['metadata']['dailyInvestigation'].update(change)
            with self.subTest(change=change):
                result = snapshot(scan, modified)
                self.assertEqual(result['investigation']['completed'], 0)
                self.assertEqual(result['investigation']['confirmedIssueIds'], [])

    def test_external_evidence_is_a_recorded_conclusion_but_not_a_new_repair(self):
        row = suspended()
        scan, issues = fixture([row])
        result = snapshot(scan, issues)
        self.assertEqual((result['investigation']['completed'], result['repair']['state']), (1, 'not_needed'))
        row['metadata']['dailyInvestigation']['blocker']['attempts'].pop('data')
        self.assertEqual(snapshot(scan, issues)['investigation']['completed'], 0)

    def test_full_delivery_is_not_inferred_from_pr_or_completed_flag_alone(self):
        row = candidate('bug', 'waiting_repair')
        scan, issues = fixture([row], complete=True)
        bugs = add_repair(scan, [row])
        bugs[0].update(identifier='GRM-4', title='修复｜问题摘要')
        issues += bugs
        result = snapshot(scan, issues)
        self.assertEqual((result['repair']['completed'], result['repair']['total']), (0, 1))
        deliver(scan, bugs[0])
        self.assertEqual(snapshot(scan, issues)['repair']['state'], 'completed')
        scan['metadata']['dailyBatch']['completedDeliveries'][0]['report']['multicaAttachmentId'] = 'pending-upload'
        result = snapshot(scan, issues)
        self.assertEqual(result['repair']['state'], 'attention')
        self.assertIsNone(result['repair']['completed'])

    def test_human_skip_and_partial_delivery_are_not_all_delivered(self):
        row = candidate('bug', 'waiting_repair')
        scan, issues = fixture([row], complete=True)
        bugs = add_repair(scan, [row], state='completed')
        scan['metadata']['dailyBatch']['outcome'] = 'finished_with_skips'
        result = snapshot(scan, issues + bugs)
        self.assertEqual((result['repair']['state'], result['repair']['completed']), ('completed_with_skips', 0))

    def test_blocked_or_paused_repair_keeps_verified_count_and_real_next_action(self):
        row = candidate('bug', 'waiting_repair')
        scan, issues = fixture([row], complete=True)
        bugs = add_repair(scan, [row], state='blocked')
        bugs[0]['metadata']['dailyBug']['blocker'] = {'kind': 'authorization_required', 'phase': 'test_deployment'}
        result = snapshot(scan, issues + bugs)
        self.assertEqual((result['repair']['state'], result['repair']['completed']), ('blocked', 0))
        self.assertIn('受阻项单列保留证据，不自动补验收', result['nextAction'])
        self.assertIn('该批次仍停在阻塞位置', result['nextAction'])
        self.assertIn('完整交付 0/1', str(board.progress_rows(result)))
        scan['metadata']['dailyBatch']['state'] = 'paused'
        self.assertIn('等待真人决定', snapshot(scan, issues + bugs)['nextAction'])

    def test_notified_block_is_shown_while_queue_continues_and_after_it_ends(self):
        rows = [candidate('first', 'waiting_repair'), candidate('second', 'waiting_repair')]
        scan, issues = fixture(rows, complete=True)
        bugs = add_repair(scan, rows)
        for index, bug in enumerate(bugs, 4):
            bug.update(identifier=f'GRM-{index}', title='修复｜问题摘要')
        block(scan, bugs[0])
        scan['metadata']['dailyBatch'].update(index=2, currentIssueId='bug-second', blockedBugIds=['bug-first'])
        result = snapshot(scan, issues + bugs)
        self.assertEqual((result['repair']['state'], result['repair']['completed'], result['repair']['blocked']),
                         ('repairing', 0, 1))
        self.assertIn('固定队列第 2/2 项 · 受阻留档 1 项', str(board.progress_rows(result)))
        scan['metadata']['dailyBatch'].update(
            state='completed', outcome='finished_with_blocked', currentIssueId=None,
            deliveredBugIds=['bug-second'], completedDeliveries=[receipt(bugs[1])])
        result = snapshot(scan, issues + bugs)
        self.assertEqual((result['repair']['state'], result['repair']['completed']), ('completed_with_blocked', 1))
        self.assertIn('受阻项单列保留证据，仅真人明确要求恢复时续作', result['nextAction'])

    def test_blocked_history_does_not_reclassify_a_fully_merged_bug_in_stage_output(self):
        row = candidate('bug', 'waiting_repair')
        scan, issues = fixture([row], complete=True)
        bugs = add_repair(scan, [row])
        block(scan, bugs[0])
        scan['metadata']['dailyBatch'].update(state='completed', outcome='finished_with_blocked',
                                            currentIssueId=None, deliveredBugIds=[], blockedBugIds=[bugs[0]['id']])
        stages = snapshot(scan, issues + bugs)
        self.assertEqual((stages['repair']['completed'], stages['repair']['blocked']), (0, 1))
        prs = [{'url': 'https://github.com/o/r/pull/1', 'repo': 'o/r', 'number': 1, 'state': 'merged'}]
        detail = {'identifier': 'GRM-4', 'url': BASE + 'GRM-4', 'summary': '已合并的历史受阻项',
                  'feedbackDate': '2026-10-21', 'investigationIssueId': row['id'], 'source': 'facebook',
                  'prs': prs, 'state': board.bug_state(prs, False, blocked=True), 'rejection': None}
        record = {'identifier': 'GRM-1', 'feedbackDate': '2026-10-21', 'createdAt': NOW.isoformat(),
                  'collected': {'canny': 2, 'facebook': 1, 'intercom': 4}, 'progress': stages}
        result = board.build_board([record], [detail], dt.date(2026, 10, 21), dt.date(2026, 10, 22))
        self.assertEqual((result['total']['released'], result['total']['rejected']), (1, 0))
        html = board.render_html(board.html_payload(result, NOW, None, '无索引'))
        for text in [board.render_markdown(result, NOW), board.render_slack(result, NOW), html]:
            self.assertIn('受阻留档 1 项', text)
            self.assertNotIn('已归不上线', text)
        self.assertIn('受阻项单列保留证据', stages['nextAction'])

    def test_registration_mismatch_or_wrong_scope_cannot_be_successful_zero(self):
        for mutation in ('missing', 'scope', 'paused'):
            scan, issues = fixture([candidate('bug')])
            if mutation == 'missing':
                issues.pop()
            elif mutation == 'scope':
                issues[1]['project_id'] = 'another-project'
            else:
                issues[1]['metadata']['dailyInvestigation']['state'] = 'paused'
            with self.subTest(mutation=mutation):
                result = snapshot(scan, issues)
                self.assertEqual(result['collection']['total'], 7)
                self.assertEqual(result['investigation']['state'], 'attention')
                self.assertIsNone(result['investigation']['completed'])
                self.assertTrue(result['warnings'])

    def test_runtime_read_failure_does_not_invent_idle_or_current_task_from_intent(self):
        scan, issues = fixture([candidate('bug')])
        scan['metadata']['dailyRound']['currentInvestigationIssueId'] = 'bug'
        result = progress.snapshot(scan, issues, None, NOW, BASE)
        self.assertFalse(result['activityKnown'])
        self.assertEqual(result['current'], [])
        self.assertIn('运行状态读取失败', '\n'.join(board.progress_lines(result)))

    def test_collection_in_progress_and_failed_source_are_visible_as_stages(self):
        scan, issues = fixture([candidate('bug')])
        scan['metadata']['dailyRound']['registrationComplete'] = False
        scan['metadata']['dailyScan'].update(coverageComplete=False, collected={'canny': 2})
        result = snapshot(scan, issues)
        self.assertEqual((result['collection']['state'], result['collection']['total']), ('collecting', None))
        self.assertEqual(result['investigation']['state'], 'registering')
        scan['metadata']['dailyScan']['sources'] = {'intercom': {'status': 'failed'}}
        self.assertEqual(snapshot(scan, issues)['collection']['state'], 'incomplete')

    def test_successful_zero_is_distinct_from_invalid_counts(self):
        scan, issues = fixture([])
        scan['metadata']['dailyScan']['collected'] = dict.fromkeys(progress.SOURCES, 0)
        result = snapshot(scan, issues)
        self.assertEqual((result['collection']['state'], result['collection']['total']), ('completed', 0))
        for value in (-1, True, '7'):
            scan['metadata']['dailyScan']['collected']['canny'] = value
            with self.subTest(value=value):
                self.assertEqual(snapshot(scan, issues)['collection']['state'], 'attention')

    def test_two_active_investigations_are_shown_but_foreign_runs_are_not(self):
        scan, issues = fixture([candidate('first'), candidate('second')])
        runs = [{'issue_id': key, 'agent_id': 'agent', 'status': 'running'} for key in ('first', 'second', 'other')]
        runs.append({'issue_id': 'first', 'agent_id': 'foreign', 'status': 'running'})
        self.assertEqual(len(snapshot(scan, issues, runs)['current']), 2)

    def test_snapshot_is_read_only(self):
        scan, issues = fixture([candidate('bug')])
        before = copy.deepcopy(issues)
        snapshot(scan, issues)
        self.assertEqual(issues, before)


class BoardStagesTests(unittest.TestCase):
    def args(self):
        return SimpleNamespace(start='2026-10-12', today='2026-10-22', project='project', ledger_issue='L',
                               issue_url_base=BASE, reviewer='U1', slack_cli='slack', duty_agent='agent')

    def test_missing_scan_ledger_still_contributes_collection_progress_and_index(self):
        scan, issues = fixture([candidate('first', 'confirmed'), candidate('second')])
        with patch.object(board, 'load_issues', return_value=issues), \
             patch.object(board, 'run_json', return_value=[]):
            scans, bugs, warnings = board.collect(self.args(), NOW)
        self.assertEqual(warnings, [])
        result = board.build_board(scans, bugs, dt.date(2026, 10, 12), dt.date(2026, 10, 22))
        self.assertTrue(result['rows'][-1]['scanned'])
        self.assertEqual((result['rows'][-1]['collected'], result['rows'][-1]['confirmed']), (7, 1))
        self.assertEqual(result['total']['confirmedWithoutDetail'], 1)
        for render in (board.render_markdown, board.render_slack):
            text = render(result, NOW)
            self.assertIn('已完成 7 条', text)
            self.assertIn('已留档 1/2 个问题', text)
            self.assertIn('尚未开始', text)
        with patch.object(board, 'load_scan_index', return_value={'records': []}) as load:
            loaded, note = board.yesterday_scan(result, scans)
        self.assertEqual((loaded['identifier'], note), ('GRM-1', None))
        load.assert_called_once_with('GRM-1')

    def test_partial_sources_keep_known_counts_in_all_channels(self):
        scan, issues = fixture([candidate('bug')])
        scan['metadata']['dailyScan'].update(coverageComplete=False, collected={'canny': 2},
                                            sources={'intercom': {'status': 'failed'}})
        with patch.object(board, 'load_issues', return_value=issues), \
             patch.object(board, 'run_json', return_value=[]):
            scans, bugs, _ = board.collect(self.args(), NOW)
        result = board.build_board(scans, bugs, dt.date(2026, 10, 21), dt.date(2026, 10, 22))
        self.assertEqual(result['rows'][-1]['collectedBySource'], {'canny': 2})
        self.assertEqual(result['rows'][-1]['collected'], 2)
        html = board.render_html(board.html_payload(result, NOW, None, None))
        for text in (board.render_markdown(result, NOW), board.render_slack(result, NOW), html):
            self.assertIn('已采集 2 条', text)
            self.assertIn('来源覆盖不完整', text)

    def test_legacy_round_uses_final_ledger_when_metadata_has_no_collection_counts(self):
        scan, issues = fixture([candidate('bug')])
        del scan['metadata']['dailyScan']['collected']
        entry = {'issue': 'GRM-1', 'kind': 'scan', 'feedbackDate': '2026-10-21',
                 'coverageComplete': True, 'collected': {'canny': 2, 'facebook': 1, 'intercom': 4}}
        comments = [{'created_at': '2026-10-22T01:00:00Z',
                     'content': board.BOARD_MARKER + '\n```json\n' + json.dumps(entry) + '\n```'}]
        with patch.object(board, 'load_issues', return_value=issues), \
             patch.object(board, 'run_json', side_effect=[comments, []]):
            scans, bugs, _ = board.collect(self.args(), NOW)
        result = board.build_board(scans, bugs, dt.date(2026, 10, 21), dt.date(2026, 10, 22))
        self.assertEqual(result['rows'][-1]['collected'], 7)
        self.assertEqual(result['rows'][-1]['progress']['collection']['state'], 'completed')
        self.assertIn('剩余调查', result['rows'][-1]['progress']['nextAction'])

    def test_collection_start_is_visible_before_any_source_finishes(self):
        scan, issues = fixture([])
        scan['metadata']['dailyRound']['registrationComplete'] = False
        scan['metadata']['dailyScan'] = {'targetDate': '2026-10-21', 'coverageComplete': False,
                                        'sources': {'canny': {'status': 'queued'}}}
        run = {'issue_id': 'scan', 'agent_id': 'agent', 'status': 'running'}
        with patch.object(board, 'load_issues', return_value=issues), \
             patch.object(board, 'run_json', side_effect=[[], [run]]):
            scans, bugs, _ = board.collect(self.args(), NOW)
        result = board.build_board(scans, bugs, dt.date(2026, 10, 21), dt.date(2026, 10, 22))
        self.assertTrue(result['rows'][-1]['scanned'])
        stage = result['rows'][-1]['progress']
        self.assertEqual(stage['collection']['state'], 'collecting')
        self.assertEqual(stage['current'][0]['phase'], '采集')
        self.assertIn('采集执行中', board.render_slack(result, NOW))

    def test_confirmations_do_not_double_count_after_bug_registration(self):
        row = candidate('bug', 'confirmed')
        scan, issues = fixture([row])
        stage = snapshot(scan, issues)
        scans = [{'identifier': 'GRM-1', 'feedbackDate': '2026-10-21', 'createdAt': 'a', 'progress': stage}]
        bugs = [{'identifier': 'GRM-3', 'feedbackDate': '2026-10-21', 'state': 'fixing', 'prs': [],
                 'investigationIssueId': 'bug'}]
        result = board.build_board(scans, bugs, dt.date(2026, 10, 21), dt.date(2026, 10, 22))
        self.assertEqual((result['total']['confirmed'], result['total']['confirmedWithoutDetail']), (1, 0))

    def test_html_uses_same_stage_values_and_escapes_current_summary(self):
        scan, issues = fixture([candidate('bug')])
        issues[1]['title'] = '调查｜</script><img src=x onerror=alert(1)>'
        stage = snapshot(scan, issues, [{'issue_id': 'bug', 'agent_id': 'agent', 'status': 'running'}])
        result = board.build_board([{'feedbackDate': '2026-10-21', 'createdAt': 'a', 'progress': stage}], [],
                                   dt.date(2026, 10, 21), dt.date(2026, 10, 22))
        payload = board.html_payload(result, NOW, None, None)
        html = board.render_html(payload)
        self.assertIn('已留档 0/1 个问题', html)
        self.assertIn('&lt;/script&gt;&lt;img', html)
        self.assertNotIn('<img', html)

    def test_native_pagination_is_bounded_and_rejects_incomplete_snapshot(self):
        with patch.object(board, 'run_json', side_effect=[
            {'issues': [{'id': 'a'}], 'offset': 0, 'total': 2, 'has_more': True},
            {'issues': [{'id': 'b'}], 'offset': 1, 'total': 2, 'has_more': False}]):
            self.assertEqual([x['id'] for x in board.load_issues('project')], ['a', 'b'])
        with patch.object(board, 'run_json', return_value={'issues': [], 'offset': 0, 'total': 1, 'has_more': True}):
            with self.assertRaises(ValueError):
                board.load_issues('project')


    def test_waiting_repair_slot_surfaces_blocking_batch_and_stalled_warning(self):
        scan, _ = fixture([])
        scan['identifier'] = 'GRM-2285'
        lanes = lane_freeze(scan, ['a'])
        conclude(lanes[0], 'a', 'confirmed')
        scan['metadata']['dailyRound'].update(
            state='ready_repair',
            investigationComplete=True,
            investigationIndex={'attachmentId': 'att-idx'},
            waitRepairSlot={'action': 'wait_repair_slot', 'blockingBatchId': 'old-scan'},
        )
        old_scan = {
            'id': 'old-scan', 'identifier': 'GRM-2237', 'project_id': 'project', 'workspace_id': 'workspace',
            'assignee_id': 'agent', 'status': 'in_progress', 'created_at': '2026-10-20T00:00:00Z',
            'metadata': {
                'dailyBatch': {'mode': 'scan', 'state': 'running', 'bugIds': ['old-bug'],
                               'index': 1, 'total': 1, 'currentIssueId': 'old-bug'},
            },
        }
        # 前轮无在途运行：应识别 waiting_slot、标记 blockingBatchActive=False 并产出阻塞告警。
        stalled = snapshot(scan, [old_scan, scan, *lanes], runs=[])
        self.assertEqual(stalled['repair']['state'], 'waiting_slot')
        self.assertEqual(stalled['repair']['blockingBatchIdentifier'], 'GRM-2237')
        self.assertFalse(stalled['repair']['blockingBatchActive'])
        self.assertEqual(stalled['repair']['total'], 1)
        self.assertIn('GRM-2237 当前无在途运行', '\n'.join(stalled['warnings']))
        self.assertIn('解除阻塞批次 GRM-2237', stalled['nextAction'])
        rows_text = dict(board.progress_rows(stalled))['修复']
        self.assertIn('被 GRM-2237 占用', rows_text)
        self.assertIn('前轮当前无在途运行，待核对', rows_text)

        # 前轮正常运行中：无 stalled warning，下一步展示等待前轮完成。
        active_run = {'issue_id': 'old-bug', 'agent_id': 'agent', 'status': 'running'}
        running = snapshot(scan, [old_scan, scan, *lanes], runs=[active_run])
        self.assertEqual(running['repair']['state'], 'waiting_slot')
        self.assertTrue(running['repair']['blockingBatchActive'])
        self.assertEqual(running['warnings'], [])
        self.assertIn('等待前轮批次 GRM-2237 完成修复', running['nextAction'])
        self.assertNotIn('前轮当前无在途运行', dict(board.progress_rows(running))['修复'])

        # 前轮完成后：本轮不再误报「等待全轮调查与汇总」，而是显示待登记固定修复队列。
        old_scan['metadata']['dailyBatch']['state'] = 'completed'
        ready = snapshot(scan, [old_scan, scan, *lanes], runs=[])
        self.assertEqual((ready['repair']['state'], ready['repair']['total']), ('ready_repair', 1))
        self.assertIn('待登记固定修复队列（1 项）', dict(board.progress_rows(ready))['修复'])
        self.assertIn('登记本轮 1 项固定修复队列', ready['nextAction'])


if __name__ == '__main__':
    unittest.main()
