import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Dimensions,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { ParticipantRole } from '../services/firestoreService';
import { COLORS } from '../theme/colors';

export interface TeamRosterMember {
  id: string;
  name: string;
  role: ParticipantRole;
  scannedCount: number;
  isCurrentUser: boolean;
}

interface TeamRosterDrawerProps {
  visible: boolean;
  sessionId: string;
  members: TeamRosterMember[];
  onClose: () => void;
}

const DRAWER_WIDTH = Math.min(310, Math.round(Dimensions.get('window').width * 0.8));

export default function TeamRosterDrawer({
  visible,
  sessionId,
  members,
  onClose,
}: TeamRosterDrawerProps) {
  const [modalMounted, setModalMounted] = useState(visible);
  const translateX = useRef(new Animated.Value(-DRAWER_WIDTH)).current;
  const backdropOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      setModalMounted(true);
      Animated.parallel([
        Animated.timing(translateX, {
          toValue: 0,
          duration: 210,
          useNativeDriver: true,
        }),
        Animated.timing(backdropOpacity, {
          toValue: 1,
          duration: 210,
          useNativeDriver: true,
        }),
      ]).start();
    } else if (modalMounted) {
      Animated.parallel([
        Animated.timing(translateX, {
          toValue: -DRAWER_WIDTH,
          duration: 180,
          useNativeDriver: true,
        }),
        Animated.timing(backdropOpacity, {
          toValue: 0,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) {
          setModalMounted(false);
        }
      });
    }
  }, [visible, modalMounted, translateX, backdropOpacity]);

  if (!modalMounted) return null;

  return (
    <Modal
      visible={modalMounted}
      transparent
      animationType="none"
      onRequestClose={onClose}
    >
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, { opacity: backdropOpacity }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        </Animated.View>

        <Animated.View
          style={[
            styles.drawer,
            {
              width: DRAWER_WIDTH,
              transform: [{ translateX }],
            },
          ]}
        >
          {/* Drawer Header */}
          <View style={styles.drawerHeader}>
            <View style={styles.drawerHeaderTop}>
              <Text style={styles.drawerTitle}>Equipo en Sesión</Text>
              <TouchableOpacity style={styles.closeButton} onPress={onClose}>
                <Text style={styles.closeButtonText}>✕</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.sessionCodeText} numberOfLines={1}>
              {sessionId || '—'}
            </Text>
            <View style={styles.memberCountPill}>
              <View style={styles.onlineDot} />
              <Text style={styles.memberCountText}>
                {members.length} {members.length === 1 ? 'miembro' : 'miembros'} en sesión
              </Text>
            </View>
          </View>

          {/* Roster List */}
          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            {members.map((member) => {
              const isLeaderRole = member.role === 'leader';
              return (
                <View
                  key={member.id}
                  style={[
                    styles.memberCard,
                    member.isCurrentUser && styles.memberCardCurrent,
                  ]}
                >
                  <View style={styles.memberInfo}>
                    <View style={styles.memberNameRow}>
                      <Text style={styles.memberName} numberOfLines={1}>
                        👤 {member.name}
                      </Text>
                      {member.isCurrentUser && (
                        <Text style={styles.youTag}>(Tú)</Text>
                      )}
                    </View>
                    <View
                      style={[
                        styles.roleBadge,
                        isLeaderRole ? styles.roleBadgeLeader : styles.roleBadgeOperator,
                      ]}
                    >
                      <Text
                        style={[
                          styles.roleBadgeText,
                          isLeaderRole ? styles.roleBadgeTextLeader : styles.roleBadgeTextOperator,
                        ]}
                      >
                        {isLeaderRole ? 'Líder' : 'Operador'}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.scanCountBox}>
                    <Text style={styles.scanCountNumber}>{member.scannedCount}</Text>
                    <Text style={styles.scanCountLabel}>paquetes</Text>
                  </View>
                </View>
              );
            })}
          </ScrollView>

          <View style={styles.drawerFooter}>
            <TouchableOpacity style={styles.footerCloseButton} onPress={onClose}>
              <Text style={styles.footerCloseButtonText}>Cerrar</Text>
            </TouchableOpacity>
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    flexDirection: 'row',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  drawer: {
    backgroundColor: COLORS.white,
    height: '100%',
    elevation: 12,
    shadowColor: '#000',
    shadowOffset: { width: 3, height: 0 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    justifyContent: 'space-between',
  },
  drawerHeader: {
    backgroundColor: COLORS.primary,
    paddingTop: 44,
    paddingHorizontal: 16,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderColor: '#e5cf00',
  },
  drawerHeaderTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  drawerTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: COLORS.accent,
  },
  closeButton: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: COLORS.white,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: COLORS.accent,
  },
  closeButtonText: {
    color: COLORS.accent,
    fontSize: 13,
    fontWeight: 'bold',
  },
  sessionCodeText: {
    fontSize: 13,
    fontWeight: 'bold',
    color: COLORS.text,
    marginTop: 4,
  },
  memberCountPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: COLORS.white,
    borderWidth: 1,
    borderColor: COLORS.accent,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
    marginTop: 8,
  },
  onlineDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: COLORS.success,
    marginRight: 6,
  },
  memberCountText: {
    fontSize: 11,
    fontWeight: 'bold',
    color: COLORS.accent,
  },
  list: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  listContent: {
    padding: 12,
    gap: 8,
  },
  memberCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: COLORS.white,
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: '#e6e6e6',
  },
  memberCardCurrent: {
    borderColor: COLORS.accent,
    borderWidth: 1.5,
  },
  memberInfo: {
    flex: 1,
    marginRight: 10,
    alignItems: 'flex-start',
  },
  memberNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
  },
  memberName: {
    fontSize: 14,
    fontWeight: 'bold',
    color: COLORS.text,
    flexShrink: 1,
  },
  youTag: {
    fontSize: 12,
    fontWeight: 'bold',
    color: COLORS.accent,
    marginLeft: 5,
  },
  roleBadge: {
    marginTop: 5,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  roleBadgeLeader: {
    backgroundColor: COLORS.primary,
  },
  roleBadgeOperator: {
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: COLORS.accent,
  },
  roleBadgeText: {
    fontSize: 11,
    fontWeight: 'bold',
  },
  roleBadgeTextLeader: {
    color: COLORS.accent,
  },
  roleBadgeTextOperator: {
    color: COLORS.accent,
  },
  scanCountBox: {
    backgroundColor: COLORS.background,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minWidth: 62,
    alignItems: 'center',
  },
  scanCountNumber: {
    fontSize: 16,
    fontWeight: 'bold',
    color: COLORS.accent,
  },
  scanCountLabel: {
    fontSize: 10,
    color: '#666',
  },
  drawerFooter: {
    padding: 12,
    backgroundColor: COLORS.white,
    borderTopWidth: 1,
    borderColor: '#eee',
  },
  footerCloseButton: {
    backgroundColor: COLORS.accent,
    borderRadius: 8,
    paddingVertical: 10,
    alignItems: 'center',
  },
  footerCloseButtonText: {
    color: COLORS.white,
    fontWeight: 'bold',
    fontSize: 14,
  },
});
