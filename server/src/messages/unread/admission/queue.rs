use std::collections::VecDeque;
use uuid::Uuid;

use super::{
    GLOBAL_WAITER_LIMIT, MEMBER_WAITER_LIMIT, ORGANIZATION_WAITER_LIMIT, Refusal, Scope, WaiterId,
};

#[derive(Default)]
pub(super) struct Queue {
    organizations: VecDeque<Organization>,
    waiting: usize,
}

struct Organization {
    id: Uuid,
    members: VecDeque<Member>,
    waiting: usize,
}

struct Member {
    id: Uuid,
    fifo: VecDeque<WaiterId>,
}

impl Queue {
    pub(super) fn len(&self) -> usize {
        self.waiting
    }

    pub(super) fn check_caps(&self, scope: Scope) -> Result<(), Refusal> {
        if self.waiting == GLOBAL_WAITER_LIMIT {
            return Err(Refusal::GlobalQueue);
        }
        if let Some(org) = self
            .organizations
            .iter()
            .find(|org| org.id == scope.organization)
        {
            if org.waiting == ORGANIZATION_WAITER_LIMIT {
                return Err(Refusal::OrganizationQueue);
            }
            if org
                .members
                .iter()
                .any(|member| member.id == scope.member && member.fifo.len() == MEMBER_WAITER_LIMIT)
            {
                return Err(Refusal::MemberQueue);
            }
        }
        Ok(())
    }

    pub(super) fn push(&mut self, scope: Scope, id: WaiterId) {
        let org = if let Some(org) = self
            .organizations
            .iter_mut()
            .find(|org| org.id == scope.organization)
        {
            org
        } else {
            self.organizations.push_back_mut(Organization {
                id: scope.organization,
                members: VecDeque::new(),
                waiting: 0,
            })
        };
        if let Some(member) = org
            .members
            .iter_mut()
            .find(|member| member.id == scope.member)
        {
            member.fifo.push_back(id);
        } else {
            org.members.push_back(Member {
                id: scope.member,
                fifo: VecDeque::from([id]),
            });
        }
        org.waiting += 1;
        self.waiting += 1;
    }

    pub(super) fn pop(&mut self) -> Option<WaiterId> {
        let mut org = self.organizations.pop_front()?;
        let mut member = org.members.pop_front()?;
        let id = member.fifo.pop_front()?;
        org.waiting -= 1;
        self.waiting -= 1;
        if !member.fifo.is_empty() {
            org.members.push_back(member);
        }
        if !org.members.is_empty() {
            self.organizations.push_back(org);
        }
        Some(id)
    }

    pub(super) fn remove(&mut self, scope: Scope, id: WaiterId) {
        if let Some(org_index) = self
            .organizations
            .iter()
            .position(|org| org.id == scope.organization)
            && let org = &mut self.organizations[org_index]
            && let Some(member_index) = org
                .members
                .iter()
                .position(|member| member.id == scope.member)
        {
            let fifo = &mut org.members[member_index].fifo;
            fifo.retain(|queued| *queued != id);
            org.waiting -= 1;
            self.waiting -= 1;
            if fifo.is_empty() {
                org.members.remove(member_index);
            }
            if org.members.is_empty() {
                self.organizations.remove(org_index);
            }
        }
    }

    #[cfg(test)]
    pub(super) fn checked_ids(&self) -> Vec<WaiterId> {
        let mut ids = Vec::new();
        for org in &self.organizations {
            assert!(!org.members.is_empty());
            let start = ids.len();
            for member in &org.members {
                assert!(!member.fifo.is_empty() && member.fifo.len() <= MEMBER_WAITER_LIMIT);
                ids.extend(&member.fifo);
            }
            assert_eq!(ids.len() - start, org.waiting);
            assert!(org.waiting <= ORGANIZATION_WAITER_LIMIT);
        }
        assert_eq!(ids.len(), self.waiting);
        assert!(self.waiting <= GLOBAL_WAITER_LIMIT);
        ids
    }
}
