"""本轮全部调查留档后才修复，以及历史停止、交付和重复调度保护。"""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('duty_queue', Path(__file__).parents[1] / 'scripts/duty-queue.py')
queue = importlib.util.module_from_spec(spec)
spec.loader.exec_module(queue)


def issue(key, **metadata):
    return {'id': key, 'project_id': 'project', 'status': 'backlog', 'assignee_id': None,
            'created_at': '2026-10-22T00:00:00Z', 'metadata': metadata}


def record(name):
    return {'attachmentId': name}


def candidate(key='investigation', state='ready'):
    data = {'schemaVersion': 1, 'mode': 'investigate', 'candidateId': 'intercom:' + key,
            'sourceScanId': 'scan', 'roundId': 'scan', 'feedbackDate': '2026-10-21', 'state': state,
            'evidenceRevision': 'v1'}
    if state not in {'ready', 'investigating'}:
        data.update(investigationRecord={**record(key), 'evidenceRevision': 'v1'}, conclusionRef=key + '#conclusion')
    if state in {'confirmed', 'waiting_repair', 'delivered'}:
        data['verification'] = {'fixable': True, 'productDecisionRequired': False,
                                'expectedBehaviorRef': key + '#expected', 'observedDeviationRef': key + '#observed',
                                'dedupeRef': key + '#dedupe'}
    return {**issue(key, dailyInvestigation=data), 'parent_issue_id': 'scan'}


def suspended():
    row = candidate('external', 'suspended_external')
    row['metadata']['dailyInvestigation']['blocker'] = {
        'kind': 'external_evidence', 'missingEvidence': '原设备发送回执', 'resumeCondition': '原设备回执可读取',
        'attempts': {key: 'attachment#' + key for key in ('source', 'implementation', 'data', 'verification')},
        'evidenceRevision': 'v1', 'checkedAt': '2026-10-22T00:00:00Z', 'nextCheckAt': '2026-10-23T00:00:00Z'}
    return row


def freeze(scan, rows, complete=False):
    ids = sorted(row['metadata']['dailyInvestigation']['candidateId'] for row in rows)
    scan['metadata']['dailyRound'] = {
        'schemaVersion': 1, 'policy': 'investigate_all_then_repair', 'state': 'investigating',
        'registrationComplete': True, 'candidateCount': len(rows),
        'candidateSetSha256': hashlib.sha256(json.dumps(ids, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest(),
        'candidateManifest': record('manifest'), 'investigationComplete': complete}
    if complete:
        scan['metadata']['dailyRound'].update(state='ready_repair', investigationIndex=record('index'))


def add_repair(scan, rows, state='running'):
    bugs = []
    for index, row in enumerate(rows, 1):
        key = 'bug-' + row['id']
        bugs.append({**issue(key, dailyBug={'mode': 'bug', 'batchId': scan['id'], 'index': index,
                                          'total': len(rows), 'state': 'running',
                                          'candidateId': row['metadata']['dailyInvestigation']['candidateId'],
                                          'investigationIssueId': row['id']}), 'parent_issue_id': scan['id']})
    scan['metadata']['dailyBatch'] = {'mode': 'scan', 'state': state, 'bugIds': [bug['id'] for bug in bugs],
                                     'index': 1, 'total': len(bugs), 'currentIssueId': bugs[0]['id']}
    return bugs


def deliver(scan, bug):
    bug['metadata']['dailyBug'].update(state='delivered', completeDelivery=True, deliveryVersion=2)
    scan['metadata']['dailyBatch'].update(
        state='completed', outcome='engineering_delivery_completed', currentIssueId=None,
        deliveredBugIds=[bug['id']], completedDeliveries=[{
            'issueId': bug['id'], 'deliveryVersion': 2, 'pr': 'https://github.com/org/repo/pull/1',
            'prHead': 'a' * 40, 'report': {**record('html'), 'multicaAttachmentId': 'html'},
            'delivery': {'permalink': 'https://slack.example/message', 'readbackVerified': True}}])


def block(scan, bug, notified=True):
    bug['metadata']['dailyBug'].update(state='blocked', blocker={
        'kind': 'permission_denied', 'reason': '测试部署需合入测试分支，当前身份无合并权限',
        'resumeCondition': '有权限的人合入测试 PR 后在任务评论继续'})
    scan['metadata']['dailyBatch'].setdefault('blockNotices', []).append(
        {'issueId': bug['id'], 'permalink': 'https://slack.example/blocked', 'readbackVerified': notified})


def receipt(bug):
    bug['metadata']['dailyBug'].update(state='delivered', completeDelivery=True, deliveryVersion=1)
    return {'issueId': bug['id'], 'deliveryVersion': 1, 'pr': 'https://github.com/org/repo/pull/2',
            'prHead': 'b' * 40, 'report': {**record('html-' + bug['id']), 'multicaAttachmentId': 'html'},
            'delivery': {'permalink': 'https://slack.example/' + bug['id'], 'readbackVerified': True}}


def comment(marker, body, author='agent', at='2026-10-22T01:00:00Z'):
    return {'author_type': 'agent' if author == 'agent' else 'member', 'author_id': author, 'created_at': at,
            'content': f'<!-- {marker} round=scan -->\n说明\n\n```json\n{json.dumps(body, ensure_ascii=False)}\n```'}


def lane_freeze(scan, keys, complete=False):
    """工位轮次：清单写在原扫描评论，两张工位卡挂在原扫描下，结论写在工位评论。"""
    ids = ['intercom:' + key for key in keys]
    scan['metadata']['dailyRound'] = {
        'schemaVersion': 1, 'policy': 'investigate_all_then_repair', 'state': 'investigating',
        'registrationComplete': True, 'candidateCount': len(ids), 'investigationStore': 'lane_comments',
        'laneIssueIds': ['lane-1', 'lane-2'],
        'candidateManifest': record('manifest'), 'investigationComplete': complete}
    if complete:
        scan['metadata']['dailyRound'].update(state='ready_repair', investigationIndex=record('index'))
    scan['_comments'] = [comment(queue.MANIFEST_MARKER, {'roundId': scan['id'], 'candidates': [
        {'candidateId': cid, 'feedbackDate': '2026-10-21', 'summary': '摘要' + cid[-1]} for cid in ids]})]
    return [{**issue(f'lane-{n}', dailyLane={'schemaVersion': 1, 'mode': 'investigate_lane', 'roundId': scan['id'],
                                              'lane': n, 'laneCount': 2, 'state': 'ready', 'currentCandidateId': None}),
             'parent_issue_id': scan['id'], 'identifier': f'GRM-L{n}', 'title': f'反馈调查｜10-21 反馈｜工位 {n}/2',
             '_comments': []} for n in (1, 2)]


def conclude(lane, key, state='excluded', at='2026-10-22T02:00:00Z', author='agent'):
    item = candidate(key, state)['metadata']['dailyInvestigation']
    lane['_comments'].append(comment(queue.RECORD_MARKER, {**item, 'laneIssueId': lane['id']}, author, at))
    return item


class FailureSkipTests(unittest.TestCase):
    def test_verified_failure_skip_settles_round_without_becoming_fixable(self):
        scan = issue('scan', dailyScan={'coverageComplete': True})
        scan['assignee_id'] = 'agent'
        scan['metadata']['dailyExecution'] = {'investigationFailurePolicy': queue.FAILURE_POLICY}
        lanes = lane_freeze(scan, ['a', 'b'], complete=True)
        item = conclude(lanes[0], 'a', 'investigating')
        item.update(state='skipped_failure', nextAction='恢复依赖后续查', failureSkip={
            'retryLimit': 2, 'runIds': ['run-1', 'run-2', 'run-3'], 'reason': '来源访问失败',
            'resumeCondition': '来源恢复访问', 'skippedAt': '2026-10-23T09:00:00Z'})
        lanes[0]['_comments'][-1] = comment(queue.RECORD_MARKER, item)
        conclude(lanes[1], 'b', 'confirmed')
        rows, pending = queue.round_candidates(scan, [scan, *lanes], 'agent')
        self.assertEqual(len(pending), 0)
        result = queue.round_plan(scan, [scan, *lanes], {row['id']: row for row in [scan, *lanes]}, 'agent')
        self.assertEqual(result['investigationIds'], ['scan:intercom:b'])
        for key in ('reason', 'resumeCondition', 'runIds', 'nextAction'):
            broken = copy.deepcopy(item)
            (broken if key == 'nextAction' else broken['failureSkip']).pop(key)
            self.assertFalse(queue.concluded(broken))
        item['failureSkip']['runIds'] = ['run-1'] * 3
        self.assertFalse(queue.concluded(item))



class LaneRoundTests(unittest.TestCase):
    def setUp(self):
        self.scan = issue('scan', dailyScan={'targetDate': '2026-10-21', 'coverageComplete': True})
        self.scan['assignee_id'] = 'agent'

    def test_records_come_from_lane_comments_with_latest_agent_record_winning(self):
        lanes = lane_freeze(self.scan, ['a', 'b', 'c'])
        conclude(lanes[0], 'a', 'excluded')
        conclude(lanes[1], 'b', 'confirmed', at='2026-10-22T02:00:00Z')
        # 人写的同格式评论（未带 manualOverride=true）不算结论；同一候选取最新的 Agent 记录。
        conclude(lanes[1], 'c', 'excluded', author='human')
        conclude(lanes[0], 'b', 'investigating', at='2026-10-22T03:00:00Z')
        rows, pending = queue.round_candidates(self.scan, [self.scan, *lanes], 'agent')
        self.assertEqual([row['id'] for row in rows], ['scan:intercom:a', 'scan:intercom:b', 'scan:intercom:c'])
        self.assertEqual([row['id'] for row in pending], ['scan:intercom:b', 'scan:intercom:c'])
        self.assertEqual(rows[0]['laneIssueId'], 'lane-1')

    def test_explicit_manual_override_member_record_supersedes_incomplete_agent_record(self):
        lanes = lane_freeze(self.scan, ['a', 'b'])
        conclude(lanes[0], 'a', 'suspended_external', at='2026-10-22T02:00:00Z')
        conclude(lanes[1], 'b', 'excluded', at='2026-10-22T02:05:00Z')
        # 未带 manualOverride=true 的普通人类评论仍被忽略。
        plain_human = {**candidate('a', 'excluded')['metadata']['dailyInvestigation'], 'laneIssueId': lanes[0]['id']}
        lanes[0]['_comments'].append(comment(queue.RECORD_MARKER, plain_human, author='human', at='2026-10-22T03:00:00Z'))
        _, pending_before = queue.round_candidates(self.scan, [self.scan, *lanes], 'agent')
        self.assertEqual([row['id'] for row in pending_before], ['scan:intercom:a'])

        # 显式携带 manualOverride=true 的人工覆写记录可结算该候选。
        override_body = {**plain_human, 'manualOverride': True}
        lanes[0]['_comments'].append(comment(queue.RECORD_MARKER, override_body, author='human', at='2026-10-22T04:00:00Z'))
        rows, pending_after = queue.round_candidates(self.scan, [self.scan, *lanes], 'agent')
        self.assertEqual(pending_after, [])
        self.assertEqual(rows[0]['metadata']['dailyInvestigation']['state'], 'excluded')

    def test_manifest_lane_roster_and_foreign_records_fail_closed(self):
        lanes = lane_freeze(self.scan, ['a'])
        for change in ('count', 'lane', 'foreign', 'manifest'):
            scan, rows = copy.deepcopy(self.scan), copy.deepcopy(lanes)
            if change == 'count':
                scan['metadata']['dailyRound']['candidateCount'] = 2
            elif change == 'lane':
                rows.pop()
            elif change == 'foreign':
                conclude(rows[0], 'unlisted')
            else:
                scan['_comments'] = []
            with self.subTest(change=change), self.assertRaises(queue.QueueError):
                queue.round_candidates(scan, [scan, *rows], 'agent')

    def test_missing_or_truncated_hashes_do_not_block_while_placeholders_still_fail(self):
        for bad in ('', ' ', 'pending-upload', 'PENDING', '<实际附件 UUID>'):
            with self.subTest(bad=bad):
                self.assertFalse(queue.verified_record({'attachmentId': bad}))
        # 兼容缺失哈希/回读字段以及历史手抄截断的 SHA-256。
        lanes = lane_freeze(self.scan, ['101'], complete=True)
        self.scan['metadata']['dailyRound']['candidateSetSha256'] = '0' * 64
        self.scan['metadata']['dailyRound']['investigationIndex'] = {
            'attachmentId': '01a1e187-141a-7746-b30f-87172c369bfe',
            'sha256': '8e5871af4050e0dd4274843db523353c82318352889e0b8635b4d906bc6a8',
            'readbackHashVerified': False,
        }
        item = conclude(lanes[0], '101', 'confirmed')
        item['investigationRecord'] = {'attachmentId': 'att-101', 'evidenceRevision': 'v1', 'sha256': 'short'}
        lanes[0]['_comments'][-1] = comment(queue.RECORD_MARKER, {**item, 'laneIssueId': lanes[0]['id']})
        confirmed = queue.round_candidates(self.scan, [self.scan, *lanes], 'agent')[0]
        bugs = add_repair(self.scan, confirmed)
        deliver(self.scan, bugs[0])
        self.scan['metadata']['dailyBatch']['completedDeliveries'][0]['report'] = {'multicaAttachmentId': 'html-uuid'}
        plan = queue.next_action([self.scan, *lanes, *bugs], [], project_id='project', agent_id='agent',
                                 current_issue_id=bugs[0]['id'], round_id='scan')
        self.assertEqual(plan['action'], 'complete_round')
        self.scan['metadata']['dailyBatch']['completedDeliveries'][0]['report']['multicaAttachmentId'] = 'pending-upload'
        self.assertFalse(queue.verified_delivery(self.scan['metadata']['dailyBatch'], bugs[0]))

    def test_lane_round_finalizes_and_repairs_with_record_identities(self):
        lanes = lane_freeze(self.scan, ['a', 'b'])
        conclude(lanes[0], 'a', 'confirmed')
        conclude(lanes[1], 'b', 'excluded')
        plan = queue.next_action([self.scan, *lanes], [], project_id='project', agent_id='agent', round_id='scan')
        self.assertEqual(plan['action'], 'finalize_round')
        lane_freeze(self.scan, ['a', 'b'], complete=True)
        plan = queue.next_action([self.scan, *lanes], [], project_id='project', agent_id='agent', round_id='scan')
        self.assertEqual((plan['action'], plan['investigationIds']), ('prepare_round_repair', ['scan:intercom:a']))
        confirmed = [row for row in queue.round_candidates(self.scan, [self.scan, *lanes], 'agent')[0]
                     if row['id'] == 'scan:intercom:a']
        bugs = add_repair(self.scan, confirmed)
        plan = queue.next_action([self.scan, *lanes, *bugs], [], project_id='project', agent_id='agent',
                                 current_issue_id=bugs[0]['id'], round_id='scan')
        self.assertEqual(plan['action'], 'resume_repair')

    def test_pending_lane_round_is_left_to_the_dispatcher(self):
        lanes = lane_freeze(self.scan, ['a'])
        plan = queue.next_action([self.scan, *lanes], [], project_id='project', agent_id='agent', round_id='scan')
        self.assertEqual(plan['action'], 'investigate_lanes')

    def test_lane_source_anchor_and_duplicate_evidence_fail_closed(self):
        lanes = lane_freeze(self.scan, ['101', '102'])
        # 兼容未写入 sourceUrl 的历史清单，也核对写有 sourceUrl 时的来源锚点。
        self.assertTrue(queue.valid_source_anchor(
            candidate('101', 'confirmed')['metadata']['dailyInvestigation'], {'candidateId': 'intercom:101'}))
        self.scan['_comments'] = [comment(queue.MANIFEST_MARKER, {'roundId': 'scan', 'candidates': [
            {'candidateId': 'intercom:101', 'feedbackDate': '2026-10-21', 'summary': '101',
             'sourceUrl': 'https://app.intercom.com/a/inbox/ws/inbox/conversation/101'},
            {'candidateId': 'intercom:102', 'feedbackDate': '2026-10-21', 'summary': '102',
             'sourceUrl': 'https://app.intercom.com/a/inbox/ws/inbox/conversation/102'}]})]
        for label, mutate in (
            ('wrong_url', lambda item: item.update(
                sourceUrl='https://app.intercom.com/a/inbox/ws/inbox/conversation/999',
                evidenceRevision='intercom:999')),
            ('wrong_revision_token', lambda item: item.update(evidenceRevision='intercom:999')),
        ):
            scan, rows = copy.deepcopy(self.scan), copy.deepcopy(lanes)
            item = conclude(rows[0], '101', 'confirmed')
            mutate(item)
            rows[0]['_comments'][-1] = comment(queue.RECORD_MARKER, {**item, 'laneIssueId': rows[0]['id']})
            with self.subTest(case=label), self.assertRaisesRegex(queue.QueueError, '来源锚点'):
                queue.round_candidates(scan, [scan, *rows], 'agent')

        for label, mutate_second in (
            ('shared_attachment', lambda second, first: second['investigationRecord'].update(
                attachmentId=first['investigationRecord']['attachmentId'])),
        ):
            scan, rows = copy.deepcopy(self.scan), copy.deepcopy(lanes)
            first = conclude(rows[0], '101', 'confirmed')
            first.update(sourceUrl='https://app.intercom.com/a/inbox/ws/inbox/conversation/101',
                         evidenceRevision='intercom:101')
            first['investigationRecord']['evidenceRevision'] = 'intercom:101'
            rows[0]['_comments'][-1] = comment(queue.RECORD_MARKER, {**first, 'laneIssueId': rows[0]['id']})
            second = conclude(rows[1], '102', 'excluded')
            second.update(sourceUrl='https://app.intercom.com/a/inbox/ws/inbox/conversation/102',
                          evidenceRevision='intercom:102')
            second['investigationRecord']['evidenceRevision'] = 'intercom:102'
            mutate_second(second, first)
            rows[1]['_comments'][-1] = comment(queue.RECORD_MARKER, {**second, 'laneIssueId': rows[1]['id']})
            with self.subTest(case=label), self.assertRaisesRegex(queue.QueueError, '复用了同一份调查报告或来源会话证据'):
                queue.round_candidates(scan, [scan, *rows], 'agent')

        # 两条确认可修项若仅引用同一个 Intercom 会话（在无 sourceUrl 的旧清单下）也拒绝。
        legacy_scan = copy.deepcopy(self.scan)
        legacy_rows = lane_freeze(legacy_scan, ['101', '102'])
        first = conclude(legacy_rows[0], '101', 'confirmed')
        first['evidenceRevision'] = 'intercom:101'
        first['investigationRecord']['evidenceRevision'] = 'intercom:101'
        legacy_rows[0]['_comments'][-1] = comment(queue.RECORD_MARKER, {**first, 'laneIssueId': legacy_rows[0]['id']})
        second = conclude(legacy_rows[1], '102', 'confirmed')
        second['evidenceRevision'] = 'intercom:101'
        second['investigationRecord']['evidenceRevision'] = 'intercom:101'
        legacy_rows[1]['_comments'][-1] = comment(queue.RECORD_MARKER, {**second, 'laneIssueId': legacy_rows[1]['id']})
        with self.assertRaisesRegex(queue.QueueError, '复用了同一份调查报告或来源会话证据'):
            queue.round_candidates(legacy_scan, [legacy_scan, *legacy_rows], 'agent')

        # 已完成调查（investigationComplete=True）的既有轮次仍可向后兼容读取。
        legacy_scan['metadata']['dailyRound']['investigationComplete'] = True
        resolved, pending = queue.round_candidates(legacy_scan, [legacy_scan, *legacy_rows], 'agent')
        self.assertEqual((len(resolved), len(pending)), (2, 0))


class ScopedPlanTests(unittest.TestCase):
    """跨轮：其它轮次的调查与修复不挡本轮；修复队列全局一次只登记一条。"""
    def setUp(self):
        self.old = issue('old', dailyScan={'coverageComplete': True})
        row = candidate('old-bug', 'waiting_repair')
        row['metadata']['dailyInvestigation'].update(roundId='old', sourceScanId='old')
        row['parent_issue_id'] = 'old'
        freeze(self.old, [row], complete=True)
        self.old_rows = [row, *add_repair(self.old, [row])]
        self.scan = issue('scan', dailyScan={'coverageComplete': True})
        self.lanes = lane_freeze(self.scan, ['a'], complete=True)
        conclude(self.lanes[0], 'a', 'confirmed')

    def plan(self, runs=(), current=None):
        return queue.next_action([self.old, *self.old_rows, self.scan, *self.lanes], list(runs), project_id='project',
                                 agent_id='agent', current_issue_id=current, round_id='scan')

    def test_new_round_repair_waits_for_the_other_batch_then_proceeds(self):
        self.assertEqual(self.plan()['action'], 'wait_repair_slot')
        self.old['metadata']['dailyBatch']['state'] = 'completed'
        self.assertEqual(self.plan()['action'], 'prepare_round_repair')

    def test_unrelated_runs_do_not_make_the_own_batch_yield(self):
        self.old['metadata']['dailyBatch']['state'] = 'completed'
        bugs = add_repair(self.scan, [row for row in queue.round_candidates(self.scan, [self.scan, *self.lanes],
                                                                            'agent')[0]])
        self.lanes += bugs
        runs = [{'issue_id': 'lane-2', 'agent_id': 'agent', 'status': 'running'},
                {'issue_id': 'bug-old-bug', 'agent_id': 'agent', 'status': 'running'}]
        self.assertEqual(self.plan(runs, current=bugs[0]['id'])['action'], 'resume_repair')
        runs.append({'issue_id': bugs[0]['id'], 'agent_id': 'agent', 'status': 'running'})
        self.assertEqual(self.plan(runs, current='scan')['action'], 'wait')


class RoundTests(unittest.TestCase):
    def setUp(self):
        self.scan = issue('scan', dailyScan={'targetDate': '2026-10-21', 'coverageComplete': True})

    def plan(self, *rows, runs=None):
        return queue.next_action([self.scan, *rows], runs or [], project_id='project', agent_id='agent',
                                 current_issue_id='current')

    def test_collection_and_registration_are_separate_before_investigation(self):
        freeze(self.scan, [])
        info = self.scan['metadata']['dailyRound']
        info.update(state='collecting', registrationComplete=False)
        self.assertEqual(self.plan()['action'], 'collect_sources')
        info['state'] = 'registering'
        self.assertEqual(self.plan()['action'], 'register_round')

    def test_confirmed_bug_waits_for_remaining_investigations(self):
        ready, confirmed = candidate('remaining'), candidate('confirmed', 'confirmed')
        freeze(self.scan, [ready, confirmed])
        before = copy.deepcopy([self.scan, ready, confirmed])
        result = self.plan(confirmed, ready)
        self.assertEqual((result['action'], result['issueId'], result['remaining']), ('investigate', 'remaining', 1))
        self.assertEqual([self.scan, ready, confirmed], before)

    def test_ordinary_investigations_are_processed_in_stable_feedback_order(self):
        older, newer = candidate('older'), candidate('newer')
        older['metadata']['dailyInvestigation']['feedbackDate'] = '2026-10-20'
        freeze(self.scan, [older, newer])
        self.assertEqual(self.plan(newer, older)['issueId'], 'older')

    def test_incomplete_count_changed_identity_and_added_candidate_fail_closed(self):
        row = candidate()
        freeze(self.scan, [row])
        with self.assertRaises(queue.QueueError):
            self.plan()
        changed = copy.deepcopy(row)
        changed['metadata']['dailyInvestigation']['candidateId'] = 'other'
        with self.assertRaises(queue.QueueError):
            self.plan(changed)
        with self.assertRaises(queue.QueueError):
            self.plan(row, candidate('late'))

    def test_unread_manifest_cannot_be_used_as_a_frozen_round(self):
        row = candidate()
        freeze(self.scan, [row])
        self.scan['metadata']['dailyRound']['candidateManifest']['attachmentId'] = 'pending-upload'
        with self.assertRaises(queue.QueueError):
            self.plan(row)

    def test_completed_flag_cannot_hide_an_uninvestigated_item(self):
        row = candidate()
        freeze(self.scan, [row], complete=True)
        with self.assertRaises(queue.QueueError):
            self.plan(row)

    def test_confirmed_items_require_behavior_dedupe_and_a_readback_record(self):
        row = candidate(state='confirmed')
        freeze(self.scan, [row])
        for key in ('expectedBehaviorRef', 'observedDeviationRef', 'dedupeRef'):
            changed = copy.deepcopy(row)
            del changed['metadata']['dailyInvestigation']['verification'][key]
            with self.subTest(key=key):
                self.assertEqual(self.plan(changed)['action'], 'investigate')
        row['metadata']['dailyInvestigation']['investigationRecord']['attachmentId'] = 'pending-upload'
        self.assertEqual(self.plan(row)['action'], 'investigate')

    def test_report_for_an_old_source_revision_cannot_close_current_investigation(self):
        row = candidate(state='confirmed')
        freeze(self.scan, [row])
        row['metadata']['dailyInvestigation']['evidenceRevision'] = 'new-source-content'
        self.assertEqual(self.plan(row)['action'], 'investigate')

    def test_non_bug_and_known_ticket_conclusions_require_saved_basis(self):
        for state in ('excluded', 'duplicate', 'cs_followed'):
            row = candidate(state=state)
            freeze(self.scan, [row])
            row['status'] = 'done'
            with self.subTest(state=state):
                self.assertEqual(self.plan(row)['action'], 'finalize_round')
                del row['metadata']['dailyInvestigation']['conclusionRef']
                with self.assertRaises(queue.QueueError):
                    self.plan(row)

    def test_only_investigated_external_evidence_counts_as_a_finished_investigation(self):
        row = suspended()
        freeze(self.scan, [row])
        self.assertEqual(self.plan(row)['action'], 'finalize_round')
        for key in ('source', 'implementation', 'data', 'verification'):
            changed = copy.deepcopy(row)
            del changed['metadata']['dailyInvestigation']['blocker']['attempts'][key]
            with self.subTest(key=key):
                self.assertEqual(self.plan(changed)['action'], 'investigate')
        row['metadata']['dailyInvestigation']['blocker'] = {'kind': 'runtime_failure'}
        self.assertEqual(self.plan(row)['action'], 'investigate')

    def test_new_source_material_invalidates_the_previous_external_block(self):
        row = suspended()
        freeze(self.scan, [row])
        item = row['metadata']['dailyInvestigation']
        item['evidenceRevision'] = 'v2'
        item['investigationRecord']['evidenceRevision'] = 'v2'
        self.assertEqual(self.plan(row)['action'], 'investigate')

    def test_all_conclusions_must_be_summarized_before_any_repair(self):
        confirmed, excluded = candidate('confirmed', 'confirmed'), candidate('excluded', 'excluded')
        freeze(self.scan, [confirmed, excluded])
        self.assertEqual(self.plan(confirmed, excluded)['action'], 'finalize_round')
        freeze(self.scan, [confirmed, excluded], complete=True)
        result = self.plan(confirmed, excluded)
        self.assertEqual((result['action'], result['investigationIds']), ('prepare_round_repair', ['confirmed']))
        self.assertEqual(self.plan(confirmed, excluded), result)

    def test_zero_candidates_and_all_non_fixable_conclusions_end_without_repair(self):
        freeze(self.scan, [], complete=True)
        self.assertEqual(self.plan()['action'], 'complete_round')
        rows = [candidate('excluded', 'excluded'), suspended()]
        freeze(self.scan, rows, complete=True)
        self.assertEqual(self.plan(*rows)['action'], 'complete_round')

    def test_missing_source_coverage_never_becomes_a_successful_zero_or_new_repair(self):
        self.scan['metadata']['dailyScan']['coverageComplete'] = False
        freeze(self.scan, [], complete=True)
        self.assertEqual(self.plan()['action'], 'attention')
        row = candidate(state='confirmed')
        freeze(self.scan, [row], complete=True)
        self.assertEqual(self.plan(row)['action'], 'attention')

    def test_an_early_repair_cannot_bypass_the_round_investigation_gate(self):
        rows = [candidate('confirmed', 'confirmed'), candidate('unread')]
        freeze(self.scan, rows)
        bugs = add_repair(self.scan, rows[:1])
        with self.assertRaises(queue.QueueError):
            self.plan(*rows, *bugs)

    def test_active_repair_requires_exactly_the_confirmed_roster(self):
        rows = [candidate('confirmed', 'confirmed'), candidate('excluded', 'excluded')]
        freeze(self.scan, rows, complete=True)
        bugs = add_repair(self.scan, rows[:1])
        self.assertEqual(self.plan(*rows, *bugs)['action'], 'resume_repair')
        bugs[0]['metadata']['dailyBug']['investigationIssueId'] = 'excluded'
        with self.assertRaises(queue.QueueError):
            self.plan(*rows, *bugs)

    def test_repair_handoff_cannot_substitute_a_different_source_candidate(self):
        row = candidate(state='confirmed')
        freeze(self.scan, [row], complete=True)
        bug = add_repair(self.scan, [row])[0]
        bug['metadata']['dailyBug']['candidateId'] = 'another-feedback'
        with self.assertRaises(queue.QueueError):
            self.plan(row, bug)

    def test_partial_repair_registration_reuses_the_same_scan_batch(self):
        row = candidate(state='confirmed')
        freeze(self.scan, [row], complete=True)
        self.scan['metadata']['dailyBatch'] = {'mode': 'scan', 'state': 'preparing', 'bugIds': [],
                                             'index': 0, 'total': 0, 'currentIssueId': None}
        self.scan['metadata']['dailyRound']['state'] = 'preparing_repair'
        self.assertEqual(self.plan(row)['action'], 'prepare_round_repair')

    def test_real_delivery_versions_and_receipts_are_required_before_round_completion(self):
        row = candidate(state='waiting_repair')
        freeze(self.scan, [row], complete=True)
        bug = add_repair(self.scan, [row])[0]
        deliver(self.scan, bug)
        self.assertEqual(self.plan(row, bug)['action'], 'complete_round')
        receipt = self.scan['metadata']['dailyBatch']['completedDeliveries'][0]
        for key, mutator in (
                ('report', lambda r: r['report'].__setitem__('multicaAttachmentId', 'pending-upload')),
                ('delivery', lambda r: r['delivery'].__setitem__('readbackVerified', False)),
        ):
            saved = copy.deepcopy(receipt)
            mutator(receipt)
            with self.subTest(key=key), self.assertRaises(queue.QueueError):
                self.plan(row, bug)
            receipt.clear()
            receipt.update(saved)
        receipt['deliveryVersion'] = 1
        with self.assertRaises(queue.QueueError):
            self.plan(row, bug)

    def test_delivered_current_only_resumes_handoff_and_requires_current_receipts(self):
        rows = [candidate('first', 'waiting_repair'), candidate('second', 'waiting_repair')]
        freeze(self.scan, rows, complete=True)
        bugs = add_repair(self.scan, rows)
        batch = self.scan['metadata']['dailyBatch']
        batch['completedDeliveries'] = [receipt(bugs[0])]
        result = self.plan(*rows, *bugs)
        self.assertEqual((result['action'], result['nextIssueId']),
                         ('advance_after_delivery', bugs[1]['id']))
        batch['completedDeliveries'][0]['deliveryVersion'] += 1
        self.assertEqual(self.plan(*rows, *bugs)['action'], 'resume_repair')
        batch['state'] = 'paused'
        self.assertEqual(self.plan(*rows, *bugs)['action'], 'attention')

    def test_notified_block_then_delivered_successor_can_resume_without_repairing_either(self):
        rows = [candidate(key, 'waiting_repair') for key in ('first', 'second', 'third')]
        freeze(self.scan, rows, complete=True)
        bugs = add_repair(self.scan, rows)
        block(self.scan, bugs[0])
        batch = self.scan['metadata']['dailyBatch']
        batch['completedDeliveries'] = [receipt(bugs[1])]
        self.assertEqual(self.plan(*rows, *bugs)['action'], 'advance_after_block')
        batch.update(index=2, currentIssueId=bugs[1]['id'], blockedBugIds=[bugs[0]['id']])
        result = self.plan(*rows, *bugs)
        self.assertEqual((result['action'], result['nextIssueId']),
                         ('advance_after_delivery', bugs[2]['id']))

    def test_notified_block_moves_to_next_item_without_counting_as_delivery(self):
        rows = [candidate('first', 'waiting_repair'), candidate('second', 'waiting_repair')]
        freeze(self.scan, rows, complete=True)
        bugs = add_repair(self.scan, rows)
        block(self.scan, bugs[0], notified=False)
        self.assertEqual(self.plan(*rows, *bugs)['action'], 'resume_repair')
        self.scan['metadata']['dailyBatch']['blockNotices'][0]['readbackVerified'] = True
        result = self.plan(*rows, *bugs)
        self.assertEqual((result['action'], result['issueId'], result['nextIssueId']),
                         ('advance_after_block', 'bug-first', 'bug-second'))
        self.assertFalse(queue.verified_delivery(self.scan['metadata']['dailyBatch'], bugs[0]))
        del bugs[0]['metadata']['dailyBug']['blocker']['resumeCondition']
        self.assertEqual(self.plan(*rows, *bugs)['action'], 'resume_repair')

    def test_round_closes_with_blocked_items_only_when_each_item_is_delivered_or_notified(self):
        rows = [candidate('first', 'waiting_repair'), candidate('second', 'waiting_repair')]
        freeze(self.scan, rows, complete=True)
        bugs = add_repair(self.scan, rows)
        block(self.scan, bugs[1])
        batch = self.scan['metadata']['dailyBatch']
        batch.update(state='completed', outcome='finished_with_blocked', currentIssueId=None, index=2,
                     deliveredBugIds=['bug-first'], blockedBugIds=['bug-second'],
                     completedDeliveries=[receipt(bugs[0])])
        result = self.plan(*rows, *bugs)
        self.assertEqual((result['action'], result['outcome'], result['blockedIssueIds']),
                         ('complete_round', 'finished_with_blocked', ['bug-second']))
        for change in ({'outcome': 'engineering_delivery_completed'}, {'blockedBugIds': ['bug-second', 'bug-first']},
                       {'deliveredBugIds': []}):
            changed = copy.deepcopy(self.scan)
            changed['metadata']['dailyBatch'].update(change)
            with self.subTest(change=change), self.assertRaises(queue.QueueError):
                queue.next_action([changed, *rows, *bugs], [], project_id='project', agent_id='agent',
                                  current_issue_id='current')
        batch['blockNotices'][0]['readbackVerified'] = False
        with self.assertRaises(queue.QueueError):
            self.plan(*rows, *bugs)

    def test_block_released_later_finishes_as_full_delivery_in_any_order(self):
        rows = [candidate('first', 'waiting_repair'), candidate('second', 'waiting_repair')]
        freeze(self.scan, rows, complete=True)
        bugs = add_repair(self.scan, rows)
        self.scan['metadata']['dailyBatch'].update(
            state='completed', outcome='engineering_delivery_completed', currentIssueId=None, index=2,
            deliveredBugIds=['bug-second', 'bug-first'], blockedBugIds=[],
            completedDeliveries=[receipt(bugs[1]), receipt(bugs[0])])
        result = self.plan(*rows, *bugs)
        self.assertEqual(result['action'], 'complete_round')
        self.assertNotIn('outcome', result)

    def test_human_skip_is_not_converted_to_verified_delivery(self):
        row = candidate(state='waiting_repair')
        freeze(self.scan, [row], complete=True)
        bug = add_repair(self.scan, [row], 'finished_with_skips')[0]
        result = self.plan(row, bug)
        self.assertEqual((result['action'], result['outcome']), ('complete_round', 'finished_with_skips'))
        self.assertNotIn('completeDelivery', bug['metadata']['dailyBug'])

    def test_completed_batch_with_human_skip_outcome_can_close_round(self):
        row = candidate(state='waiting_repair')
        freeze(self.scan, [row], complete=True)
        bug = add_repair(self.scan, [row], 'completed')[0]
        self.scan['metadata']['dailyBatch'].update(
            outcome='finished_with_skips', currentIssueId=None, deliveredBugIds=[], completedDeliveries=[])
        before = copy.deepcopy([self.scan, row, bug])
        result = self.plan(row, bug)
        self.assertEqual((result['action'], result['outcome']), ('complete_round', 'finished_with_skips'))
        self.assertEqual([self.scan, row, bug], before)
        self.assertEqual(row['metadata']['dailyInvestigation']['state'], 'waiting_repair')
        self.assertNotIn('completeDelivery', bug['metadata']['dailyBug'])

    def test_completed_skip_still_requires_round_evidence_and_repair_identity(self):
        row = candidate(state='waiting_repair')
        freeze(self.scan, [row], complete=True)
        bug = add_repair(self.scan, [row], 'completed')[0]
        self.scan['metadata']['dailyBatch'].update(outcome='finished_with_skips', currentIssueId=None)
        row['metadata']['dailyInvestigation']['investigationRecord']['attachmentId'] = 'pending-upload'
        with self.assertRaises(queue.QueueError):
            self.plan(row, bug)
        row['metadata']['dailyInvestigation']['investigationRecord']['attachmentId'] = 'investigation'
        bug['metadata']['dailyBug']['candidateId'] = 'another-feedback'
        with self.assertRaises(queue.QueueError):
            self.plan(row, bug)

    def test_legacy_attachments_and_candidates_are_not_reimported_or_restarted(self):
        self.scan['metadata']['dailyScan'].update(currentPending=494, pendingCandidatesAttachmentId='legacy')
        row = candidate()
        del row['metadata']['dailyInvestigation']['roundId']
        self.assertEqual(self.plan(row)['action'], 'idle')
        row['status'] = 'cancelled'
        row['metadata']['dailyInvestigation']['state'] = 'cancelled'
        self.assertEqual(self.plan(row)['action'], 'idle')

    def test_finished_new_round_does_not_return_to_a_global_candidate_queue(self):
        freeze(self.scan, [], complete=True)
        self.scan['metadata']['dailyRound']['state'] = 'completed'
        old = candidate('old')
        del old['metadata']['dailyInvestigation']['roundId']
        self.assertEqual(self.plan(old)['action'], 'idle')

    def test_paused_and_cancelled_current_round_members_are_not_reopened(self):
        for state in ('paused', 'cancelled'):
            row = candidate(state=state)
            freeze(self.scan, [row])
            with self.subTest(state=state), self.assertRaises(queue.QueueError):
                self.plan(row)

    def test_active_run_prevents_duplicate_dispatch(self):
        row = candidate()
        freeze(self.scan, [row])
        run = {'issue_id': row['id'], 'agent_id': 'agent', 'status': 'queued'}
        self.assertEqual(self.plan(row, runs=[run])['action'], 'wait')
        run['issue_id'] = 'current'
        self.assertEqual(self.plan(row, runs=[run])['action'], 'investigate')

    def test_wrong_parent_owner_scope_and_protocol_fail_closed(self):
        row = candidate()
        freeze(self.scan, [row])
        for change in ({'parent_issue_id': 'other'}, {'assignee_id': 'other'}, {'project_id': 'other'},
                       {'metadata': {'dailyInvestigation': '{broken'}}):
            with self.subTest(change=change), self.assertRaises(queue.QueueError):
                self.plan({**row, **change})
        self.scan['metadata']['dailyRound']['schemaVersion'] = 99
        with self.assertRaises(queue.QueueError):
            self.plan(row)


class SnapshotTests(unittest.TestCase):
    def test_all_pages_are_loaded_and_only_native_read_commands_are_used(self):
        first = candidate('first')
        first.update(status='in_progress')
        with patch.object(queue, 'query', side_effect=[
            {'id': 'project'}, {'id': 'agent', 'max_concurrent_tasks': 1},
            {'issues': [first], 'has_more': True, 'total': 2, 'offset': 0},
            {'issues': [candidate('second')], 'has_more': False, 'total': 2, 'offset': 1}, [],
        ]) as query:
            issues, runs = queue.snapshot(['multica'], 'project', 'agent', 'current')
        self.assertEqual([row['id'] for row in issues], ['first', 'second'])
        self.assertEqual(runs, [])
        self.assertIn(['issue', 'list', '--project', 'project', '--limit', '100', '--offset', '1',
                       '--sort', 'created_at', '--direction', 'asc'], [call.args[1] for call in query.call_args_list])
        self.assertEqual(query.call_args.args[1], ['issue', 'runs', 'first', '--active'])

    def test_incomplete_pagination_and_wrong_concurrency_cannot_be_reported_as_idle(self):
        for responses in ([{'id': 'project'}, {'id': 'agent', 'max_concurrent_tasks': 5}],
                          [{'id': 'project'}, {'id': 'agent', 'max_concurrent_tasks': 1},
                           {'issues': [], 'has_more': True, 'total': 1, 'offset': 0}]):
            with self.subTest(responses=responses), patch.object(queue, 'query', side_effect=responses):
                with self.assertRaises(queue.QueueError):
                    queue.snapshot(['multica'], 'project', 'agent', 'current')

    def test_json_string_metadata_has_same_meaning_as_object(self):
        row = candidate()
        row['metadata']['dailyInvestigation'] = json.dumps(row['metadata']['dailyInvestigation'])
        self.assertEqual(queue.meta(row, 'dailyInvestigation')['candidateId'], 'intercom:investigation')

    def test_round_scoped_snapshot_skips_unrelated_rounds_and_comments(self):
        scan = issue('scan', dailyRound={'schemaVersion': 1, 'investigationStore': 'lane_comments',
                                          'state': 'investigating'})
        lane = {**issue('lane-1', dailyLane={'roundId': 'scan', 'state': 'investigating'}),
                'parent_issue_id': 'scan', 'status': 'in_progress'}
        other_scan = issue('other', dailyRound={'schemaVersion': 1, 'investigationStore': 'lane_comments',
                                                'state': 'investigating'})
        other_lane = {**issue('other-lane', dailyLane={'roundId': 'other', 'state': 'investigating'}),
                      'parent_issue_id': 'other', 'status': 'in_progress'}
        other_bug = {**issue('other-bug', dailyBug={'batchId': 'other'}), 'status': 'in_progress'}
        all_issues = [scan, lane, other_scan, other_lane, other_bug]
        with patch.object(queue, 'query', side_effect=[
            {'id': 'project'}, {'id': 'agent', 'max_concurrent_tasks': 2},
            {'issues': all_issues, 'has_more': False, 'total': len(all_issues), 'offset': 0},
            [{'id': 'c-scan'}], [{'id': 'c-lane'}], [],
        ]) as query:
            issues, runs = queue.snapshot(['multica'], 'project', 'agent', 'scan', round_id='scan')
        commands = [call.args[1] for call in query.call_args_list]
        self.assertEqual(commands[3:], [
            ['issue', 'comment', 'list', 'scan', '--full', '--compact'],
            ['issue', 'comment', 'list', 'lane-1', '--full', '--compact'],
            ['issue', 'runs', 'lane-1', '--active'],
        ])
        self.assertEqual(runs, [])
        by_id = {row['id']: row for row in issues}
        self.assertIn('_comments', by_id['scan'])
        self.assertIn('_comments', by_id['lane-1'])
        self.assertNotIn('_comments', by_id['other'])
        self.assertNotIn('_comments', by_id['other-lane'])

    def test_lane_round_candidates_accepts_v3_conclusion_and_report_shape(self):
        scan = {
            **issue('scan', dailyRound={
                'schemaVersion': 1, 'policy': 'investigate_all_then_repair', 'state': 'ready_repair',
                'candidateCount': 2, 'candidateManifest': {'attachmentId': 'att-manifest'},
                'registrationComplete': True, 'investigationComplete': True,
                'investigationStore': 'lane_comments', 'laneIssueIds': ['lane-1', 'lane-2'],
                'investigationIndex': {'attachmentId': 'att-index'},
            }),
            '_comments': [{
                'author_type': 'agent', 'author_id': 'agent', 'created_at': '2026-11-21T01:00:00Z',
                'content': '<!-- daily-round-manifest:v3 round=scan -->\n```json\n' + json.dumps({
                    'roundId': 'scan', 'candidates': [
                        {'candidateId': 'intercom:conv-1', 'feedbackDate': '2026-11-20',
                         'sourceUrl': 'https://app.intercom.com/a/inbox/oh5g31xm/inbox/conversation/1'},
                        {'candidateId': 'intercom:conv-2', 'feedbackDate': '2026-11-20',
                         'sourceUrl': 'https://app.intercom.com/a/inbox/oh5g31xm/inbox/conversation/2'},
                    ]
                }) + '\n```',
            }],
        }
        lane1 = {
            **issue('lane-1', dailyLane={'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'investigate_lane',
                                        'roundId': 'scan', 'lane': 1, 'laneCount': 2}),
            'parent_issue_id': 'scan', 'status': 'in_review',
            '_comments': [{
                'author_type': 'agent', 'author_id': 'agent', 'created_at': '2026-11-21T02:00:00Z',
                'content': '<!-- daily-investigation:v3 round=scan candidate=intercom:conv-1 -->\n```json\n' + json.dumps({
                    'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'investigate',
                    'roundId': 'scan', 'sourceScanId': 'scan', 'candidateId': 'intercom:conv-1',
                    'feedbackDate': '2026-11-20', 'conclusion': 'confirmed',
                    'evidenceRevision': 'intercom:1',
                    'report': {'attachmentId': 'att-1', 'readbackVerified': True},
                    'verification': {
                        'fixable': True, 'productDecisionRequired': False,
                        'customerSymptomLinkRef': 'https://app.intercom.com/a/inbox/oh5g31xm/inbox/conversation/1',
                        'expectedBehaviorRef': 'expected', 'observedDeviationRef': 'observed', 'dedupeRef': 'no-dup',
                    },
                }) + '\n```',
            }],
        }
        lane2 = {
            **issue('lane-2', dailyLane={'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'investigate_lane',
                                        'roundId': 'scan', 'lane': 2, 'laneCount': 2}),
            'parent_issue_id': 'scan', 'status': 'in_review',
            '_comments': [{
                'author_type': 'agent', 'author_id': 'agent', 'created_at': '2026-11-21T02:05:00Z',
                'content': '<!-- daily-investigation:v3 round=scan candidate=intercom:conv-2 -->\n```json\n' + json.dumps({
                    'schemaVersion': 1, 'protocolVersion': 3, 'mode': 'investigate',
                    'roundId': 'scan', 'sourceScanId': 'scan', 'candidateId': 'intercom:conv-2',
                    'feedbackDate': '2026-11-20', 'conclusion': 'excluded',
                    'conclusionRef': 'expected behavior', 'evidenceRevision': 'intercom:2',
                    'report': {'attachmentId': 'att-2', 'readbackVerified': True},
                }) + '\n```',
            }],
        }
        rows, pending = queue.lane_round_candidates(scan, [scan, lane1, lane2], 'agent')
        self.assertEqual(len(rows), 2)
        self.assertEqual(pending, [])
        self.assertEqual(rows[0]['metadata']['dailyInvestigation']['state'], 'confirmed')
        self.assertEqual(rows[0]['metadata']['dailyInvestigation']['investigationRecord']['attachmentId'], 'att-1')

    def test_round_bugs_mismatch_error_includes_actual_and_expected_investigation_ids(self):
        scan = {
            **issue('scan', dailyRound={
                'schemaVersion': 1, 'policy': 'investigate_all_then_repair', 'state': 'repairing',
                'candidateCount': 1, 'candidateManifest': {'attachmentId': 'att-manifest'},
                'registrationComplete': True, 'investigationComplete': True,
                'investigationStore': 'lane_comments', 'laneIssueIds': ['lane-1', 'lane-2'],
                'investigationIndex': {'attachmentId': 'att-index'},
            }, dailyBatch={
                'mode': 'scan', 'state': 'running', 'bugIds': ['bug-1'],
                'index': 1, 'total': 1, 'currentIssueId': 'bug-1',
            }, dailyScan={'coverageComplete': True}),
            '_comments': [{
                'author_type': 'agent', 'author_id': 'agent', 'created_at': '2026-11-21T01:00:00Z',
                'content': '<!-- daily-round-manifest:v3 round=scan -->\n```json\n' + json.dumps({
                    'roundId': 'scan', 'candidates': [
                        {'candidateId': 'intercom:conv-1', 'feedbackDate': '2026-11-20',
                         'sourceUrl': 'https://app.intercom.com/a/inbox/oh5g31xm/inbox/conversation/1'},
                    ]
                }) + '\n```',
            }],
        }
        lane = {
            **issue('lane-1', dailyLane={'schemaVersion': 1, 'mode': 'investigate_lane',
                                        'roundId': 'scan', 'lane': 1, 'laneCount': 2}),
            'parent_issue_id': 'scan', 'status': 'done',
            '_comments': [{
                'author_type': 'agent', 'author_id': 'agent', 'created_at': '2026-11-21T02:00:00Z',
                'content': '<!-- daily-investigation:v3 round=scan candidate=intercom:conv-1 -->\n```json\n' + json.dumps({
                    'schemaVersion': 1, 'mode': 'investigate', 'roundId': 'scan', 'sourceScanId': 'scan',
                    'candidateId': 'intercom:conv-1', 'feedbackDate': '2026-11-20', 'state': 'confirmed',
                    'evidenceRevision': 'intercom:1',
                    'investigationRecord': {'attachmentId': 'att-1', 'evidenceRevision': 'intercom:1'},
                    'verification': {
                        'fixable': True, 'productDecisionRequired': False,
                        'expectedBehaviorRef': 'expected', 'observedDeviationRef': 'observed', 'dedupeRef': 'no-dup',
                    },
                }) + '\n```',
            }],
        }
        lane2 = {
            **issue('lane-2', dailyLane={'schemaVersion': 1, 'mode': 'investigate_lane',
                                         'roundId': 'scan', 'lane': 2, 'laneCount': 2}),
            'parent_issue_id': 'scan', 'status': 'done', '_comments': [],
        }
        bad_bug = {
            **issue('bug-1', dailyBug={
                'mode': 'bug', 'batchId': 'scan', 'index': 1, 'total': 1,
                'candidateId': 'intercom:conv-1', 'investigationIssueId': 'scan',
                'state': 'queued', 'deliveryVersion': 0, 'reviewState': 'pending',
            }),
            'identifier': 'GRM-2242', 'parent_issue_id': 'scan', 'assignee_id': 'agent',
        }
        with self.assertRaisesRegex(
            queue.QueueError,
            r'修复任务与已确认调查的候选身份不一致（bug=GRM-2242, actual=scan, expected=scan:intercom:conv-1）',
        ):
            queue.next_action([scan, lane, lane2, bad_bug], [], project_id='project', agent_id='agent',
                              current_issue_id='scan', round_id='scan')

    def test_valid_confirmation_enforces_main_check_and_rejects_already_fixed(self):
        base = {
            'fixable': True,
            'productDecisionRequired': False,
            'expectedBehaviorRef': 'r#expected',
            'observedDeviationRef': 'r#observed',
            'dedupeRef': 'r#dedupe',
            'customerSymptomLinkRef': 'r#causal',
        }
        self.assertFalse(queue.valid_confirmation({'verification': {**base, 'alreadyFixed': True}}))
        self.assertFalse(queue.valid_confirmation({'verification': {**base, 'stillReproducibleOnMain': False}}))
        good_mc = {
            'targetRepo': 'MoeGolibrary/Boarding_Desktop',
            'verifiedMainSha': '9d7ef65899436ce3dba433624d30241b1bc46b29',
            'stillReproducibleOnMain': True,
            'recentPrChecked': True,
        }
        self.assertTrue(queue.valid_confirmation({'verification': {**base, 'mainCheck': good_mc}}))
        # 过期本地目录名、非法 SHA、未查近期 PR、缺少因果链均须拒绝
        self.assertFalse(queue.valid_confirmation({'verification': {
            **base, 'mainCheck': {**good_mc, 'targetRepo': 'Moe/second_desktop'},
        }}))
        self.assertFalse(queue.valid_confirmation({'verification': {
            **base, 'mainCheck': {**good_mc, 'verifiedMainSha': 'main'},
        }}))
        self.assertFalse(queue.valid_confirmation({'verification': {
            **base, 'mainCheck': {**good_mc, 'recentPrChecked': False},
        }}))
        no_link = {k: v for k, v in base.items() if k != 'customerSymptomLinkRef'}
        self.assertFalse(queue.valid_confirmation({'verification': {**no_link, 'mainCheck': good_mc}}))

    def test_no_fix_close_advances_silently_and_completes_round_without_blocked_flag(self):
        scan = issue('scan', dailyScan={'coverageComplete': True},
                     dailyExecution={'schemaVersion': 1, 'policy': 'lane_investigation_serial_repair_v2',
                                     'laneCount': 2, 'repairConcurrency': 1,
                                     'schedulerRevision': 'a' * 40, 'runtimeId': 'rt'})
        inv_a = candidate('a', state='waiting_repair')
        inv_b = candidate('b', state='waiting_repair')
        freeze(scan, [inv_a, inv_b], complete=True)
        bug_a, bug_b = add_repair(scan, [inv_a, inv_b])
        bug_a['metadata']['dailyBug'].update(
            state='closed_no_fix',
            noFixClose={'kind': 'already_fixed', 'reason': '已由 PR #7468 修复', 'evidenceRef': 'PR#7468'},
        )
        # 缺少父批次 noFixClosures 时不得越过
        step = queue.next_action([scan, inv_a, inv_b, bug_a, bug_b], [], project_id='project', agent_id='agent',
                                 current_issue_id=bug_a['id'], round_id='scan')
        self.assertEqual(step['action'], 'resume_repair')

        # 补齐父批次 noFixClosures 后返回 advance_after_no_fix，无需 Slack 通知
        scan['metadata']['dailyBatch']['noFixClosures'] = [
            {'issueId': bug_a['id'], 'kind': 'already_fixed', 'reason': '已由 PR #7468 修复'},
        ]
        step = queue.next_action([scan, inv_a, inv_b, bug_a, bug_b], [], project_id='project', agent_id='agent',
                                 current_issue_id=bug_a['id'], round_id='scan')
        self.assertEqual(step['action'], 'advance_after_no_fix')
        self.assertEqual(step['nextIssueId'], bug_b['id'])

        # 两项均为 closed_no_fix 时，批次以 finished_no_fix_needed 正常结束
        bug_b['metadata']['dailyBug'].update(
            state='closed_no_fix',
            noFixClose={'kind': 'investigation_invalidated', 'reason': '原假设证伪', 'evidenceRef': 'report#1'},
        )
        scan['metadata']['dailyBatch'].update(
            state='completed', currentIssueId=None, outcome='finished_no_fix_needed',
            deliveredBugIds=[], blockedBugIds=[], closedNoFixBugIds=[bug_a['id'], bug_b['id']],
            noFixClosures=[
                {'issueId': bug_a['id'], 'kind': 'already_fixed', 'reason': '已由 PR #7468 修复'},
                {'issueId': bug_b['id'], 'kind': 'investigation_invalidated', 'reason': '原假设证伪'},
            ],
        )
        done = queue.next_action([scan, inv_a, inv_b, bug_a, bug_b], [], project_id='project', agent_id='agent',
                                 current_issue_id=bug_b['id'], round_id='scan')
        self.assertEqual(done['action'], 'complete_round')
        self.assertEqual(done['outcome'], 'finished_no_fix_needed')
        self.assertEqual(done['closedNoFixIssueIds'], [bug_a['id'], bug_b['id']])


if __name__ == '__main__':
    unittest.main()
