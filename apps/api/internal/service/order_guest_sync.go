package service

import (
	"net/mail"
	"strings"

	"github.com/dujiao-next/internal/constants"
	"github.com/dujiao-next/internal/logger"
	"github.com/dujiao-next/internal/models"
	"github.com/dujiao-next/internal/telegramidentity"
)

type GuestOrderSyncResult struct {
	EmailVerified    bool  `json:"email_verified"`
	PlaceholderEmail bool  `json:"placeholder_email"`
	LinkedCount      int64 `json:"linked_count"`
}

func guestOrderAccountEmail(raw string) string {
	email := strings.ToLower(strings.TrimSpace(raw))
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email || len(email) > 254 || telegramidentity.IsPlaceholderEmail(email) {
		return ""
	}
	return email
}

// HasVerifiedEmailOwnership 登录兼容标记、普通改密及 Telegram 登录时间均不能证明核验者身份。
func (s *OrderService) HasVerifiedEmailOwnership(user *models.User) (bool, error) {
	if user == nil || user.ID == 0 || user.EmailVerifiedAt == nil || strings.ToLower(strings.TrimSpace(user.Status)) != constants.UserStatusActive || s.emailVerifyCodeRepo == nil {
		return false, nil
	}
	email := guestOrderAccountEmail(user.Email)
	if email == "" {
		return false, nil
	}
	return s.emailVerifyCodeRepo.HasVerifiedOwner(user.ID, email)
}

func (s *OrderService) SyncGuestOrdersForUser(tenant TenantContext, userID uint, orderPassword string) (*GuestOrderSyncResult, error) {
	if userID == 0 {
		return nil, ErrNotFound
	}
	user, err := s.userRepo.GetByID(userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, ErrNotFound
	}
	if strings.ToLower(strings.TrimSpace(user.Status)) != constants.UserStatusActive {
		return nil, ErrUserDisabled
	}
	email := guestOrderAccountEmail(user.Email)
	if email == "" {
		return &GuestOrderSyncResult{PlaceholderEmail: true}, nil
	}
	verified, err := s.HasVerifiedEmailOwnership(user)
	if err != nil {
		return nil, err
	}
	result := &GuestOrderSyncResult{EmailVerified: verified}
	password := strings.TrimSpace(orderPassword)
	if !verified && (password == "" || len(password) > 200) {
		return result, nil
	}
	result.LinkedCount, err = s.orderRepo.ClaimPaidGuestOrdersByEmailScoped(user.ID, email, password, !verified, orderScopeFromTenant(tenant))
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *OrderService) syncVerifiedGuestOrders(tenant TenantContext, userID uint) {
	if s.userRepo == nil || s.emailVerifyCodeRepo == nil {
		return
	}
	if _, err := s.SyncGuestOrdersForUser(tenant, userID, ""); err != nil {
		logger.Warnw("guest_order_sync_failed", "user_id", userID)
	}
}
